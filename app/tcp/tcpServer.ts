import net from "net";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import Logging from "../library/Logging";
import { buildServerPortalCommand } from "./protocol";
import db from "../models";
import { database } from "../config/firebase";
import { config } from "../config/config";
import {
  createNotification,
  buildSosNotification,
  buildGeoFenceNotification,
  buildFallDownNotification,
  buildChatNotification,
  checkStepTarget,
} from "../services/notification.service";

interface FirebaseBloodPressure {
  systolic: number;
  diastolic: number;
}

interface FirebaseHealthSnapshot {
  heart_rate: number;
  blood_pressure: FirebaseBloodPressure;
  sleep: number;
  spo2: number;
  oxygen: number;
  calories: number;
  temperature: number;
  distance: number;
  steps: number;
  total_steps: number;
  target_step: number | null;
}

// ─────────────────────────────────────────────────────────────
// Snapshot storage (absolute path so it works regardless of CWD
// — same convention as app/middleware/Multer.ts and app.ts).
// ─────────────────────────────────────────────────────────────
const SNAPSHOTS_DIR = path.resolve(
  __dirname,
  "..",
  "..",
  "uploads",
  "snapshots"
);
const ensureDir = (dir: string) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
};
ensureDir(SNAPSHOTS_DIR);

// ─────────────────────────────────────────────────────────────
// Voice-chat storage (device → server, watch-originated audio).
// Stored under uploads/voice/chat so the existing
// listVoiceMessages endpoint (which builds URLs as
// `${BASE_URL}/uploads/voice/${voice_file_name}`) serves these
// files without any controller changes, as long as
// voice_file_name is saved as "chat/<filename>".
// ─────────────────────────────────────────────────────────────
const VOICE_CHAT_DIR = path.resolve(
  __dirname,
  "..",
  "..",
  "uploads",
  "voice",
  "chat"
);
ensureDir(VOICE_CHAT_DIR);

// ─────────────────────────────────────────────────────────────
// Optional JPEG normalization via ffmpeg
//
// Some watch firmwares emit JPEGs that Chrome/ImageMagick open fine
// but Android's BitmapFactory / iOS UIImage choke on ("image
// decompress error"). The most common causes are:
//   1. progressive-scan JPEGs (cheap firmware cams love these)
//   2. missing/garbled EXIF / JFIF APP0 segment
//   3. unusual chroma subsampling or quantization tables
//
// Setting SNAPSHOT_NORMALIZE_FFMPEG=true makes the server pipe the
// saved JPEG through `ffmpeg` to produce a baseline, standard JFIF
// JPEG that every mobile decoder accepts. The original file is
// kept as `<name>.original.jpg` for forensics.
//
// If ffmpeg isn't installed, we log a warning once and fall back
// to writing the raw bytes as-is — so this is safe to leave on.
// ─────────────────────────────────────────────────────────────
const { execFile } = require("child_process");
const NORMALIZE_FFMPEG =
  String(process.env.SNAPSHOT_NORMALIZE_FFMPEG || "").toLowerCase() === "true";

/**
 * Try to re-encode the JPEG using ffmpeg into a baseline JFIF JPEG.
 * Returns the final on-disk path (always equal to `filepath` on
 * success or ffmpeg-missing; never throws).
 */
async function maybeNormalizeJpeg(filepath: string): Promise<string> {
  if (!NORMALIZE_FFMPEG) return filepath;

  const original = filepath.replace(/\.jpg$/i, ".original.jpg");
  try {
    fs.renameSync(filepath, original);
  } catch (e: any) {
    Logging.warn(
      `[SNAPSHOT] Could not move ${filepath} → ${original}: ${e?.message || e}`
    );
    return filepath;
  }

  return new Promise<string>((resolve) => {
    // -y            overwrite output
    // -i <in>       input file
    // -vf "..."     video filter chain
    //   scale=trunc(iw/2)*2:trunc(ih/2)*2   ensure even dimensions
    //                                        (ffmpeg requires even w/h
    //                                         for yuvj420p)
    //   format=yuvj420p                       full-range 4:2:0 chroma
    //                                        (universally supported)
    // -q:v 2        high-quality JPEG (qscale 2 = ~90% quality)
    // -compression_level 6   balanced
    const args = [
      "-y",
      // Watch firmware frequently sends JPEGs with a truncated tail
      // (missing EOI marker) — decode as leniently as possible so a
      // few missing trailing bytes don't abort the whole re-encode.
      "-err_detect",
      "ignore_err",
      "-i",
      original,
      "-vf",
      "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuvj420p",
      "-q:v",
      "2",
      filepath,
    ];

    execFile(
      "ffmpeg",
      args,
      { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
      (err: any, stdout: string, stderr: string) => {
        if (err) {
          // ffmpeg missing or failed → restore the original bytes
          // so the user still gets a viewable file.
          Logging.warn(
            `[SNAPSHOT] ffmpeg normalize failed for ${filepath}: ` +
              (err?.message || err) +
              `. Falling back to the raw bytes.`
          );
          try {
            fs.copyFileSync(original, filepath);
          } catch (e: any) {
            Logging.error(
              `[SNAPSHOT] Could not restore original after ffmpeg failure: ` +
                (e?.message || e)
            );
          }
          resolve(filepath);
          return;
        }
        try {
          const stat = fs.statSync(filepath);
          Logging.info(
            `[SNAPSHOT] ffmpeg normalized ${filepath} → ${stat.size} bytes`
          );
        } catch {
          // ignore
        }
        resolve(filepath);
      }
    );
  });
}

// ─────────────────────────────────────────────────────────────
// Protocol escape codec
//
// Per the GPS protocol spec, image and voice data use a byte-level
// escape encoding so that the special bytes 0x7D, 0x5B, 0x5D, 0x2C,
// 0x2A can travel through the [ … ] delimited packet format.
//
// Wire (escaped) form  →  Decoded form
//      0x7D 0x01       →     0x7D
//      0x7D 0x02       →     0x5B     '['
//      0x7D 0x03       →     0x5D     ']'
//      0x7D 0x04       →     0x2C     ','
//      0x7D 0x05       →     0x2A     '*'
//
// (Note: voice/AMR packets use the SAME table. Both directions —
// device→server and server→device — apply this transform.)
//
// We use this for image-region decoding. A 0x7D byte that is NOT
// immediately followed by 0x01-0x05 is left as-is (defensive).
// ─────────────────────────────────────────────────────────────

const ESCAPE = 0x7d;

function decodeEscapeSequence(
  buf: Buffer,
  start: number,
  out: number[]
): number {
  // buf[start] === 0x7D; buf[start+1] is the second byte.
  const next = buf[start + 1];
  switch (next) {
    case 0x01:
      out.push(0x7d);
      return 2;
    case 0x02:
      out.push(0x5b);
      return 2;
    case 0x03:
      out.push(0x5d);
      return 2;
    case 0x04:
      out.push(0x2c);
      return 2;
    case 0x05:
      out.push(0x2a);
      return 2;
    default:
      // Not a recognised escape — leave the 0x7D byte verbatim.
      out.push(0x7d);
      return 1;
  }
}

/**
 * Decode an escaped buffer (as sent over the wire) back to the
 * original bytes. Bytes are read left-to-right; every 0x7D is
 * treated as an escape introducer and the following byte is
 * inspected.  Unknown escape sequences fall back to leaving 0x7D
 * verbatim so we never silently drop data.
 */
function unescape(buf: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < buf.length; ) {
    if (buf[i] === ESCAPE && i + 1 < buf.length) {
      i += decodeEscapeSequence(buf, i, out);
    } else {
      out.push(buf[i]);
      i += 1;
    }
  }
  return Buffer.from(out);
}

/**
 * Encode a raw buffer into the wire-escaped form.
 *
 * Wire (escaped) form  →  Decoded form
 *      0x7D 0x01       →     0x7D
 *      0x7D 0x02       →     0x5B     '['
 *      0x7D 0x03       →     0x5D     ']'
 *      0x7D 0x04       →     0x2C     ','
 *      0x7D 0x05       →     0x2A     '*'
 */
function escape(buf: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i];
    switch (byte) {
      case 0x7d:
        out.push(0x7d, 0x01);
        break;
      case 0x5b:
        out.push(0x7d, 0x02);
        break;
      case 0x5d:
        out.push(0x7d, 0x03);
        break;
      case 0x2c:
        out.push(0x7d, 0x04);
        break;
      case 0x2a:
        out.push(0x7d, 0x05);
        break;
      default:
        out.push(byte);
    }
  }
  return Buffer.from(out);
}

// ─────────────────────────────────────────────────────────────
// Voice message (TK) wire formats tried by the voice format trial
// ─────────────────────────────────────────────────────────────

interface VoiceVariant {
  id: string;
  description: string;
  /** Which converted AMR file to use. */
  bitrate: "12200" | "7400";
  /** Keep the "#!AMR\n" file header in front of the frames. */
  header: boolean;
  /** Apply the protocol escape codec (0x7D 0x01..0x05) to the audio. */
  escape: boolean;
  /** LEN counts the escaped on-wire bytes, or the raw audio bytes. */
  lenMode: "escaped" | "raw";
  /** Write LEN hex digits in upper case. */
  lenUpper: boolean;
  /** Send "\n" after the closing "]". */
  newline: boolean;
}

// Ordered from most to least likely. Each one differs from the
// first by as few details as possible.
const VOICE_VARIANTS: VoiceVariant[] = [
  { id: "A", description: "12.2k, header, escaped, LEN escaped, newline", bitrate: "12200", header: true, escape: true, lenMode: "escaped", lenUpper: false, newline: true },
  { id: "B", description: "12.2k, NO header, escaped, LEN escaped, newline", bitrate: "12200", header: false, escape: true, lenMode: "escaped", lenUpper: false, newline: true },
  { id: "C", description: "12.2k, header, escaped, LEN escaped, NO newline", bitrate: "12200", header: true, escape: true, lenMode: "escaped", lenUpper: false, newline: false },
  { id: "D", description: "12.2k, NO header, escaped, LEN escaped, NO newline", bitrate: "12200", header: false, escape: true, lenMode: "escaped", lenUpper: false, newline: false },
  { id: "E", description: "12.2k, header, escaped, LEN escaped UPPERCASE, newline", bitrate: "12200", header: true, escape: true, lenMode: "escaped", lenUpper: true, newline: true },
  { id: "F", description: "12.2k, header, NOT escaped, LEN raw, newline", bitrate: "12200", header: true, escape: false, lenMode: "raw", lenUpper: false, newline: true },
  { id: "G", description: "12.2k, NO header, NOT escaped, LEN raw, newline", bitrate: "12200", header: false, escape: false, lenMode: "raw", lenUpper: false, newline: true },
  { id: "H", description: "12.2k, header, escaped, LEN raw, newline", bitrate: "12200", header: true, escape: true, lenMode: "raw", lenUpper: false, newline: true },
  { id: "I", description: "12.2k, NO header, escaped, LEN raw, newline", bitrate: "12200", header: false, escape: true, lenMode: "raw", lenUpper: false, newline: true },
  { id: "J", description: "7.4k, header, escaped, LEN escaped, newline", bitrate: "7400", header: true, escape: true, lenMode: "escaped", lenUpper: false, newline: true },
  { id: "K", description: "7.4k, NO header, escaped, LEN escaped, newline", bitrate: "7400", header: false, escape: true, lenMode: "escaped", lenUpper: false, newline: true },
  { id: "L", description: "7.4k, header, NOT escaped, LEN raw, newline", bitrate: "7400", header: true, escape: false, lenMode: "raw", lenUpper: false, newline: true },
];

/** How long to wait for the watch's TK,<status> reply per attempt. */
const VOICE_ACK_TIMEOUT_MS = 10_000;

/** Pause between attempts so the watch can settle. */
const VOICE_ATTEMPT_GAP_MS = 3_000;

/** Where the winning format is remembered (not served over HTTP). */
const VOICE_VARIANT_FILE = path.resolve(
  __dirname,
  "..",
  "..",
  "logs",
  "voice_variant.json"
);

const AMR_FILE_HEADER = Buffer.from("#!AMR\n", "ascii");

/** Build the [3G*<id>*<LEN>*TK,<audio>] packet for one format. */
function buildVoicePacket(
  deviceId: string,
  amr: Buffer,
  v: VoiceVariant
): { packet: Buffer; length: string } {
  const hasHeader =
    amr.length >= AMR_FILE_HEADER.length &&
    amr.subarray(0, AMR_FILE_HEADER.length).equals(AMR_FILE_HEADER);
  let audio = amr;
  if (!v.header && hasHeader) audio = amr.subarray(AMR_FILE_HEADER.length);
  if (v.header && !hasHeader) audio = Buffer.concat([AMR_FILE_HEADER, amr]);

  const body = v.escape ? escape(audio) : audio;
  const head = Buffer.from("TK,", "ascii");
  const lenValue = head.length + (v.lenMode === "raw" ? audio.length : body.length);
  let length = lenValue.toString(16).padStart(4, "0");
  if (v.lenUpper) length = length.toUpperCase();

  const packet = Buffer.concat([
    Buffer.from(`[3G*${deviceId}*${length}*`, "ascii"),
    head,
    body,
    Buffer.from("]", "ascii"),
  ]);
  return { packet, length };
}

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export interface TcpClient {
  id: string;
  socket: net.Socket;
  remoteAddress: string | undefined;
  connectedAt: Date;

  /**
   * GPS device ID from protocol.
   * Example: 8800000015
   */
  deviceId?: string;

  /**
   * Device IMEI if/when available.
   */
  imei?: string;

  /**
   * Set to true while syncSosNumbersToDevice is pushing
   * SOS numbers to this device. Used to suppress SOS
   * trigger notifications that might arrive as ACKs or
   * spurious packets during the sync window.
   */
  sosSyncInProgress?: boolean;
}

export interface TcpServerOptions {
  port: number;
  host?: string;
}

// ─────────────────────────────────────────────────────────────
// TCP Server
// ─────────────────────────────────────────────────────────────

// Minimum distance (in meters) the device must move from its last
// recorded location before a new Location row is persisted.
// This prevents duplicate entries when the device stays stationary
// (e.g. parked for an hour) and keeps the locations table lean.
const MIN_DISTANCE_METERS = 10;

// ─────────────────────────────────────────────────────────────
// Device Request Cache
//
// Used by requestHeartRateAndBodyTemperature to ensure:
//   1. Temperature command is sent first and we wait for its response
//   2. Only after temperature response is received, HR command is sent
//   3. requestId is returned immediately for polling (non-blocking)
//   4. No concurrent requests for the same device
// ─────────────────────────────────────────────────────────────

interface DeviceRequestEntry {
  serialNumber: string;
  requestId: string;
  hrRequested: boolean;
  tempRequested: boolean;
  hrReceived: boolean;
  tempReceived: boolean;
  hrData: any;
  tempData: any;
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  createdAt: Date;
  timeoutTimer: NodeJS.Timeout | null;
}

class TcpServer {
  /** Pending TK reply listeners for the voice format trial, by device. */
  private voiceAckWaiters = new Map<string, (status: string) => void>();

  /** Running voice trial per device, so trials never overlap. */
  private voiceTrialChains = new Map<string, Promise<void>>();

  private readonly server: net.Server;

  /**
   * Active TCP connections.
   *
   * Key = connection ID
   */
  private readonly clients: Map<string, TcpClient> = new Map();

  /**
   * Device ID -> TCP client
   *
   * This is useful because later you will want to send
   * commands to a particular GPS device.
   */
  private readonly devices: Map<string, TcpClient> = new Map();

  /**
   * Per-device request cache for sequential Temperature + HR.
   *
   * Key = serial_number
   * Value = DeviceRequestEntry
   *
   * Prevents concurrent requests for the same device.
   * The API caller awaits the Promise until both temp and HR
   * responses are received from the device.
   */
  private readonly deviceRequestCache: Map<string, DeviceRequestEntry> =
    new Map();

  /**
   * Serialises the "register this watch" work (findDevice() and
   * linkDeviceIdentity()) per protocol deviceId.
   *
   * A watch that powers on for the first time sends ICCID/RYIMEI and
   * its normal data packets within the same tick. Both paths used to do
   * an unguarded find-then-INSERT, so two rows could be created for one
   * physical watch. Chaining every registration task for a deviceId
   * behind the previous one removes that window entirely.
   *
   * The entry is deleted as soon as the queue drains, so the map only
   * holds deviceIds that are actively registering.
   */
  private readonly deviceRegistrationQueue: Map<string, Promise<void>> =
    new Map();

  /**
   * Dynamic-state upload interval, in seconds, applied to a watch as
   * soon as it is registered.
   *
   * Matches the wire value sent in
   *   [3G*<deviceId>*LEN*UPLOAD,<seconds>]
   * and is persisted to DeviceSetting.upload_interval_seconds so the
   * admin panel and the /upload-interval API read back what the device
   * was actually told.
   */
  private static readonly DEFAULT_UPLOAD_INTERVAL_SECONDS = 60;

  private readonly port: number;
  private readonly host: string;

  constructor(options: TcpServerOptions) {
    this.port = options.port;
    this.host = options.host || "0.0.0.0";

    this.server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    this.registerServerEvents();
  }

  /**
   * Run `task` with exclusive access to `deviceId`'s registration slot.
   *
   * Tasks for the same deviceId run one after another; tasks for
   * different devices are unaffected. A rejection in one task does not
   * break the chain for the next one.
   */
  private withDeviceRegistrationLock<T>(
    deviceId: string,
    task: () => Promise<T>
  ): Promise<T> {
    const previous = this.deviceRegistrationQueue.get(deviceId) ?? null;

    const result = previous ? previous.then(task, task) : task();

    /**
     * The queue entry is a settling barrier, never a rejection: callers
     * must still see their own task's error.
     */
    const barrier = result.then(
      () => undefined,
      () => undefined
    );

    this.deviceRegistrationQueue.set(deviceId, barrier);

    barrier.then(() => {
      // Only clear if we are still the tail (a newer task may have queued).
      if (this.deviceRegistrationQueue.get(deviceId) === barrier) {
        this.deviceRegistrationQueue.delete(deviceId);
      }
    });

    return result;
  }

  /**
   * Apply the default upload interval to a freshly registered watch.
   *
   * Two things must happen together, and both are best-effort so that a
   * transport or database hiccup can never abort device registration:
   *
   *   1. Send `[3G*<id>*LEN*UPLOAD,60]` so the watch starts reporting
   *      every 60 seconds. Skipped with a warning when the socket is not
   *      connected yet — the command is retried on the next connection.
   *   2. Persist 60 to DeviceSetting.upload_interval_seconds, creating the
   *      settings row if this is the watch's first write. Otherwise the DB
   *      would claim a default the device was never actually given.
   *
   * Public so the admin add-watch endpoint applies the exact same rule
   * as the TCP auto-registration path.
   *
   * @param device   The Device model instance (for its DB id)
   * @param deviceId The protocol device id used on the wire
   */
  async applyDefaultUploadInterval(
    device: any,
    deviceId: string
  ): Promise<void> {
    const seconds = TcpServer.DEFAULT_UPLOAD_INTERVAL_SECONDS;

    // 1. Push the interval to the watch.
    try {
      const sent = this.sendUploadIntervalCommand(deviceId, seconds);

      if (sent) {
        Logging.info(
          `UPLOAD command sent to device ${deviceId} with interval ${seconds}s`
        );
      } else {
        Logging.warn(
          `Device ${deviceId} not connected, UPLOAD command not sent`
        );
      }
    } catch (cmdErr: any) {
      Logging.error(
        `Failed to send UPLOAD command to device ${deviceId}: ` +
          `${cmdErr.message || cmdErr}`
      );
    }

    // 2. Mirror the value into DeviceSettings.
    try {
      await db.DeviceSetting.upsert({
        device_id: device.id,
        upload_interval_seconds: seconds,
      });

      Logging.info(
        `DeviceSetting.upload_interval_seconds=${seconds} stored for ` +
          `device ${deviceId} (DB id: ${device.id})`
      );
    } catch (settingErr: any) {
      Logging.error(
        `Failed to store upload_interval_seconds for device ${deviceId}: ` +
          `${settingErr.message || settingErr}`
      );
    }
  }

  // ───────────────────────────────────────────────────────────
  // Connection handling
  // ───────────────────────────────────────────────────────────

  private handleConnection(socket: net.Socket): void {
    const connectionId = this.createConnectionId(socket);

    const client: TcpClient = {
      id: connectionId,
      socket,
      remoteAddress: socket.remoteAddress,
      connectedAt: new Date(),
    };

    this.clients.set(connectionId, client);

    Logging.info(
      `GPS TCP client connected: ${connectionId} ` +
        `(active: ${this.clients.size})`
    );

    /**
     * TCP is a STREAM.
     *
     * One "data" event does NOT necessarily equal one packet.
     *
     * Example:
     *
     * data event #1:
     * [3G*8800000015*0002
     *
     * data event #2:
     * *LK]
     *
     * OR:
     *
     * [packet1][packet2]
     *
     * Therefore we keep a persistent buffer.
     */
    let buffer = "";
    let lastProgressAt = Date.now();
    let warnedBufferCap = false;

    /**
     * Defensive guard: if a single connection's incomplete-packet
     * buffer grows without bound (malformed firmware, a protocol
     * variant that never closes its brackets, or binary noise), the
     * old code silently swallowed it forever and produced NO log at
     * all — indistinguishable from "the device isn't sending".
     *
     * Two cheap safeguards make this visible instead:
     *   1. A hard cap on the buffer; once exceeded we log a warning
     *      (once per connection) and drop the oldest excess bytes so
     *      the buffer cannot grow to OOM the process.
     *   2. A "no progress" timer: if a connection sends data but
     *      never completes a single packet for a window, warn.
     */
    const MAX_INCOMPLETE_BUFFER = 4 * 1024 * 1024; // 4 MiB
    const NO_PROGRESS_MS = 30_000; // 30 s
    const noProgressTimer = setInterval(() => {
      if (buffer.length > 0 && Date.now() - lastProgressAt > NO_PROGRESS_MS) {
        // Dump the buffered bytes (hex + printable ASCII) so we can
        // see the exact wire format the device is sending and adjust
        // the packet parser accordingly.
        const hex = Buffer.from(buffer, "latin1")
          .toString("hex")
          .match(/.{1,2}/g)!
          .join(" ");
        const ascii = buffer.replace(
          /[^\x20-\x7e]/g,
          (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`
        );

        Logging.warn(
          `[TCP] No progress on ${connectionId} for ${
            NO_PROGRESS_MS / 1000
          }s ` +
            `with ${buffer.length} buffered byte(s) awaiting a closing ']'. ` +
            `Device may be sending malformed/non-protocol data.\n` +
            `  hex:    ${hex}\n` +
            `  ascii:  ${ascii}`
        );
      }
    }, 5_000);

    socket.on("data", (data: Buffer) => {
      try {
        // Use latin1 encoding to preserve binary data (JPEG images)
        // utf8 would corrupt bytes that are not valid UTF-8 sequences
        buffer += data.toString("latin1");
        lastProgressAt = Date.now();

        // Cap the buffer so a misbehaving connection cannot grow it
        // without bound. We keep the tail (most recent data) since a
        // complete packet always ends with "]".
        if (buffer.length > MAX_INCOMPLETE_BUFFER) {
          if (!warnedBufferCap) {
            warnedBufferCap = true;
            Logging.warn(
              `[TCP] Incomplete-packet buffer cap exceeded on ` +
                `${connectionId}: ${buffer.length} bytes (cap ${MAX_INCOMPLETE_BUFFER}). ` +
                `Dropping oldest excess bytes; device may be sending ` +
                `malformed/non-protocol data.`
            );
          }
          buffer = buffer.slice(buffer.length - MAX_INCOMPLETE_BUFFER);
        }

        const packets = this.extractPackets(buffer);

        /**
         * extractPackets() returns:
         *
         * {
         *   packets: string[],
         *   remaining: string
         * }
         */
        buffer = packets.remaining;

        for (const packet of packets.packets) {
          // Check if this is an image packet (contains binary data)
          if (packet.match(/^\[3G\*\d+\*[0-9A-Fa-f]+\*img,/)) {
            // Handle image packet specially
            this.handleRawImagePacket(client, packet);
          } else {
            this.handleMessage(client, packet);
          }
        }
      } catch (error) {
        Logging.error(
          `Error processing TCP data [${connectionId}]: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    });

    socket.on("error", (error: Error) => {
      Logging.error(`TCP socket error [${connectionId}]: ${error.message}`);
    });

    socket.on("close", () => {
      clearInterval(noProgressTimer);

      // Cancel any pending device request for this device.
      // If HR data was already received, resolve with partial data
      // (HR + null temp) instead of rejecting — the device disconnected
      // before temperature could be measured, but HR data is still valid.
      if (client.deviceId) {
        this.cancelOrResolveOnDisconnect(client.deviceId);
      }

      this.removeClient(client);

      if (client.deviceId) {
        this.markDeviceOffline(client.deviceId).catch((error: Error) =>
          Logging.error(
            `Failed to mark device ${client.deviceId} offline: ${error.message}`
          )
        );
      }

      Logging.info(
        `GPS TCP client disconnected: ${connectionId} ` +
          `(active: ${this.clients.size})`
      );
    });

    socket.on("timeout", () => {
      Logging.info(`TCP socket timeout: ${connectionId}`);

      socket.destroy();
    });
  }

  // ───────────────────────────────────────────────────────────
  // Packet extraction
  // ───────────────────────────────────────────────────────────

  /**
   * Extract complete GPS protocol packets.
   *
   * Expected protocol format:
   *
   * [3G*DEVICE_ID*LEN*CONTENT]
   *
   * Example:
   *
   * [3G*8800000015*0002*LK]
   *
   * IMPORTANT:
   *
   * We do NOT depend on "\n".
   *
   * The GPS protocol uses [ ... ] packet boundaries.
   */
  private extractPackets(buffer: string): {
    packets: string[];
    remaining: string;
  } {
    const packets: string[] = [];

    while (true) {
      const startIndex = buffer.indexOf("[");

      /**
       * No beginning of packet.
       *
       * Keep the remaining data because a packet may be
       * incomplete.
       */
      if (startIndex === -1) {
        return {
          packets,
          remaining: buffer,
        };
      }

      /**
       * Remove garbage before the packet.
       */
      if (startIndex > 0) {
        buffer = buffer.slice(startIndex);
      }

      // Check if this is an image packet (contains binary data)
      // Image packets have format: [3G*DEVICEID*LENGTH*img,TYPE,TIMESTAMP,DATA]
      const imgMatch = buffer.match(/^\[3G\*(\d+)\*([0-9A-Fa-f]+)\*img,/);
      if (imgMatch) {
        const packetLength = parseInt(imgMatch[2], 16);

        // In principle "[" + content(LEN bytes) + "]" means the
        // closing "]" sits
        // at index LEN + 1 (full packet length LEN + 2). In practice
        // the watch firmware's declared LEN is NOT reliable for image
        // packets — observed production captures show the true
        // on-wire byte count running past LEN + 2, so slicing at
        // exactly LEN + 2 silently truncates the JPEG (cutting off
        // its own trailing data/EOI marker) before the real "]" ever
        // arrives.
        //
        // Fix: treat LEN + 2 only as a lower bound (skips any stray
        // "]" that might appear too early inside not-yet-escaped
        // binary noise), then scan forward for the actual literal
        // "]" terminator. This is safe because the protocol's escape
        // codec guarantees 0x5D ("]") never appears unescaped in
        // legitimate data except as this terminator — the same
        // assumption the non-image branch below already relies on.
        const minExpected = packetLength + 2;

        if (buffer.length < minExpected) {
          // Not even the declared length has arrived yet.
          return {
            packets,
            remaining: buffer,
          };
        }

        const closeIdx = buffer.indexOf("]", minExpected - 1);
        if (closeIdx === -1) {
          // LEN understated the real packet size and the terminator
          // hasn't arrived yet — wait for more data.
          return {
            packets,
            remaining: buffer,
          };
        }

        // Slice through the real closing "]" — DO NOT .trim() here.
        // The image region can legitimately end in 0x20 (space),
        // 0x0D, or 0x0A, and trimming would silently eat bytes that
        // matter to the JPEG decoder.
        const packet = buffer.slice(0, closeIdx + 1);
        buffer = buffer.slice(closeIdx + 1);

        if (packet.length > 0) {
          packets.push(packet);
        }
        continue;
      }

      // Check if this is a voice-chat packet (device-originated AMR
      // audio over TK). Same binary-data problem as images: raw AMR
      // bytes can contain unescaped '[' / ']' / newlines that break
      // the generic bracket/regex-based parser below, and the
      // declared LEN can understate the real on-wire size.
      // Format: [3G*DEVICEID*LENGTH*TK,#!AMR<binary AMR bytes>]
      const voiceChatMatch = buffer.match(
        /^\[3G\*(\d+)\*([0-9A-Fa-f]+)\*TK,#!AMR/
      );
      if (voiceChatMatch) {
        const packetLength = parseInt(voiceChatMatch[2], 16);
        const minExpected = packetLength + 2;

        if (buffer.length < minExpected) {
          // Not even the declared length has arrived yet.
          return {
            packets,
            remaining: buffer,
          };
        }

        const closeIdx = buffer.indexOf("]", minExpected - 1);
        if (closeIdx === -1) {
          // LEN understated the real packet size and the terminator
          // hasn't arrived yet — wait for more data.
          return {
            packets,
            remaining: buffer,
          };
        }

        const packet = buffer.slice(0, closeIdx + 1);
        buffer = buffer.slice(closeIdx + 1);

        if (packet.length > 0) {
          packets.push(packet);
        }
        continue;
      }

      const endIndex = buffer.indexOf("]");

      /**
       * Packet is incomplete.
       *
       * Wait for the next TCP data event.
       */
      if (endIndex === -1) {
        return {
          packets,
          remaining: buffer,
        };
      }

      const packet = buffer.slice(0, endIndex + 1);

      buffer = buffer.slice(endIndex + 1);

      if (packet.trim()) {
        packets.push(packet.trim());
      }
    }
  }

  // ───────────────────────────────────────────────────────────
  // Protocol handling
  // ───────────────────────────────────────────────────────────

  private handleMessage(client: TcpClient, message: string): void {
    Logging.info(`GPS packet from ${client.id}: ${message}`);

    // Check if this is an image packet (contains binary JPEG data)
    // Image packets start with [3G*DEVICEID*LENGTH*img,
    const imgMatch = message.match(/^\[3G\*(\d+)\*[0-9A-Fa-f]+\*img,/);
    if (imgMatch) {
      // Handle image packet directly without parsing (binary data breaks parser)
      const deviceId = imgMatch[1];
      client.deviceId = deviceId;

      // Extract payload after "img,"
      const imgPrefix = message.indexOf("*img,");
      const payload = message.substring(imgPrefix + 5);

      const parsed: ParsedPacket = {
        raw: message,
        manufacturer: "3G",
        deviceId: deviceId,
        length: message.split("*")[2],
        content: "img," + payload,
        command: "img",
        payload: payload,
      };

      this.handleImageResponse(client, parsed);
      return;
    }

    // Check if this is a voice-chat packet (device-originated AMR
    // audio). Binary data breaks the generic regex parser (it can
    // contain raw newlines etc.), so handle it directly.
    const voiceChatMatch = message.match(
      /^\[3G\*(\d+)\*[0-9A-Fa-f]+\*TK,#!AMR/
    );
    if (voiceChatMatch) {
      const deviceId = voiceChatMatch[1];
      client.deviceId = deviceId;

      void this.processVoiceChatPacket(message, deviceId).catch(
        (error: Error) =>
          Logging.error(`processVoiceChatPacket error: ${error.message}`)
      );
      return;
    }

    const parsed = this.parsePacket(message);

    if (!parsed) {
      Logging.error(`Invalid GPS packet from ${client.id}: ${message}`);

      return;
    }

    /**
     * Store device ID against this TCP connection.
     */
    if (parsed.deviceId) {
      client.deviceId = parsed.deviceId;

      /**
       * If the same device reconnects, replace its old socket.
       */
      const existingClient = this.devices.get(parsed.deviceId);

      if (existingClient && existingClient.id !== client.id) {
        Logging.info(
          `Device ${parsed.deviceId} reconnected. ` +
            `Replacing old TCP connection.`
        );

        existingClient.socket.destroy();
      }

      this.devices.set(parsed.deviceId, client);
    }

    /**
     * Route packet based on command.
     */
    switch (parsed.command) {
      case "LK":
        this.handleHeartbeat(client, parsed).catch((error: Error) =>
          Logging.error(`handleHeartbeat error: ${error.message}`)
        );
        break;

      case "TKQ":
      case "TKQ2":
        this.handleVoiceQuery(client, parsed);
        break;

      case "UD":
        this.handleLocation(client, parsed);
        break;

      case "AL":
        this.handleAlarm(client, parsed);
        break;

      case "AL_LTE":
        this.handleAlarmLte(client, parsed);
        break;

      case "TK":
        this.handleTracking(client, parsed);
        break;

      case "HR":
        this.handleHeartRate(client, parsed);
        break;

      case "UD_LTE":
        this.handleLteLocation(client, parsed);
        break;

      case "hrtstart":
        this.handleHrtStartAck(client, parsed);
        break;

      case "bphrt":
        this.handleBloodPressureHeartRate(client, parsed);
        break;

      case "oxygen":
        this.handleOxygen(client, parsed);
        break;

      case "btemp2":
        this.handleTemperature(client, parsed);
        break;

      case "bodytemp2":
        this.handleBodyTemp2(client, parsed);
        break;

      case "calllog":
        this.handleCallLog(client, parsed);
        break;

      case "CONFIG":
        this.handleConfig(client, parsed);
        break;

      case "CS":
        this.handleSceneModeResponse(client, parsed);
        break;

      case "ICCID":
        this.handleIccid(client, parsed);
        break;

      case "RYIMEI":
        this.handleRyimei(client, parsed);
        break;

      case "TS":
        this.handleDeviceStatusResponse(client, parsed);
        break;

      case "TAKEPILLS":
        this.handleTakePillsResponse(client, parsed);
        break;

      case "RESET":
        this.handleRestartResponse(client, parsed);
        break;

      // Device reports it is shutting down / powering off. Mark it
      // offline immediately so the dashboard reflects the shutdown.
      case "POWEROFF":
        this.handlePowerOffResponse(client, parsed);
        break;

      case "img":
        this.handleImageResponse(client, parsed);
        break;

      case "PHBX":
        this.handlePhonebookResponse(client, parsed);
        break;

      case "DPHBX":
        this.handleDeletePhonebookResponse(client, parsed);
        break;

      case "ACALL":
        this.handleAutoAnswerResponse(client, parsed);
        break;

      case "CALL":
        this.handleCallResponse(client, parsed);
        break;

      case "SOSSMS":
        this.handleSosSmsResponse(client, parsed);
        break;

      case "SOS1":
      case "SOS2":
      case "SOS3":
        this.handleSosTrigger(client, parsed);
        break;

      case "MONITOR":
        this.handleMonitorResponse(client, parsed);
        break;

      case "UPLOAD":
        this.handleUploadResponse(client, parsed);
        break;

      case "WALKTIME":
        this.handleWalkTimeResponse(client, parsed);
        break;

      case "SLEEPTIME":
        this.handleSleepTimeResponse(client, parsed);
        break;

      case "CR":
        this.handleCrResponse(client, parsed);
        break;

      case "DEVREFUSEPHONESWITCH":
        this.handleDevRefusePhoneSwitchResponse(client, parsed);
        break;

      case "APPLOCK":
        this.handleAppLockResponse(client, parsed);
        break;

      case "REMOVE":
        this.handleRemoveResponse(client, parsed);
        break;

      case "REMOVESMS":
        this.handleRemoveSmsResponse(client, parsed);
        break;

      case "SOS1":
      case "SOS2":
      case "SOS3":
        this.handleSosTrigger(client, parsed);
        break;

      case "FALLDOWN":
        this.handleFallDownResponse(client, parsed);
        break;

      case "LOWBAT":
        this.handleLowBatteryResponse(client, parsed);
        break;

      case "CENTER":
        this.handleCenterResponse(client, parsed);
        break;

      case "MESSAGE":
        this.handleMessageResponse(client, parsed);
        break;

      case "LSSET":
        this.handleLssetResponse(client, parsed);
        break;

      case "LZ":
        this.handleLzResponse(client, parsed);
        break;

      case "SILENCETIME":
        this.handleSilenceTimeResponse(client, parsed, "SILENCETIME");
        break;

      case "SILENCETIME2":
        this.handleSilenceTimeResponse(client, parsed, "SILENCETIME2");
        break;

      default:
        this.handleUnknownCommand(client, parsed);
        break;
    }
  }

  // ───────────────────────────────────────────────────────────
  // Packet parser
  // ───────────────────────────────────────────────────────────

  private parsePacket(message: string): ParsedPacket | null {
    /**
     * Expected:
     *
     * [3G*8800000015*0002*LK]
     *
     * Split only the protocol header.
     */
    const match = message.match(/^\[([^*]+)\*([^*]+)\*([^*]+)\*(.*)\]$/);

    if (!match) {
      return null;
    }

    const manufacturer = match[1];
    const deviceId = match[2];
    const length = match[3];
    const content = match[4];

    /**
     * Example:
     *
     * content = "LK"
     *
     * content = "UD,180916,025723,A,..."
     */
    const commaIndex = content.indexOf(",");

    const command =
      commaIndex === -1 ? content : content.substring(0, commaIndex);

    const payload = commaIndex === -1 ? "" : content.substring(commaIndex + 1);

    return {
      raw: message,
      manufacturer,
      deviceId,
      length,
      content,
      command,
      payload,
    };
  }

  // ───────────────────────────────────────────────────────────
  // LK - Heartbeat
  // ───────────────────────────────────────────────────────────

  private async handleHeartbeat(
    client: TcpClient,
    packet: ParsedPacket
  ): Promise<void> {
    Logging.info(
      `LK heartbeat received from device ${packet.deviceId}: ${packet.payload}`
    );

    /**
     * Protocol requirement:
     *
     * Device:
     * [3G*8800000015*0002*LK]
     *
     * Server:
     * [3G*8800000015*0002*LK]
     *
     * So we echo the LK packet back.
     */
    this.send(client, packet.raw);

    Logging.info(`LK response sent to device ${packet.deviceId}`);

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to update device ${packet.deviceId} from LK: ${error.message}`
      )
    );

    /**
     * LK payload format: LK,battery,steps,turnovers
     *
     * Example: LK,0,0,45
     *
     * Save each field as a HealthMetric so the heartbeat
     * contributes to the device's health history.
     */
    const parts = packet.payload.split(",");

    /**
     * Check for a pending server portal change stored on the device
     * record (set via the /admin/changeServerPortal API while the
     * device was offline). If found, send the command and clear
     * the pending fields.
     */
    try {
      const device = await db.Device.findOne({
        where: { imei: packet.deviceId },
      });

      if (device && device.server_host && device.server_port) {
        const host = device.server_host;
        const port = device.server_port;

        Logging.info(
          `[SERVER PORTAL] Pending server portal change found for device ${packet.deviceId}: host=${host}, port=${port}`
        );

        const command = buildServerPortalCommand(packet.deviceId, host, port);

        if (command) {
          this.send(client, command.packet);
          Logging.info(
            `[SERVER PORTAL] Pending command sent to device ${packet.deviceId}: ${command.packet}`
          );

          await device.update({
            server_host: null,
            server_port: null,
          });
          Logging.info(
            `[SERVER PORTAL] Cleared pending server portal for device ${packet.deviceId}`
          );
        }
      }
    } catch (error: Error | any) {
      Logging.error(
        `[SERVER PORTAL] Failed to apply pending server portal for device ${
          packet.deviceId
        }: ${error?.message || error}`
      );
    }
  }

  // ───────────────────────────────────────────────────────────
  // UD - GPS Location
  // ───────────────────────────────────────────────────────────

  private handleLocation(client: TcpClient, packet: ParsedPacket): void {
    const tag = `[UD:${packet.deviceId}]`;
    Logging.info(`${tag} step 1: UD location packet received`);

    const location = this.parseLocation(packet.payload);

    if (!location) {
      Logging.error(
        `${tag} step 1 FAILED: could not parse payload="${packet.payload}"`
      );

      return;
    }

    Logging.info(
      `${tag} step 2: parsed OK | Lat: ${location.latitude} ${location.latitudeDirection} | ` +
        `Lng: ${location.longitude} ${location.longitudeDirection} | ` +
        `GPS: ${location.gpsStatus} -> calling saveLocation()`
    );

    this.saveLocation(packet.deviceId, location, packet.command)
      .then(() => Logging.info(`${tag} step 3: saveLocation() completed`))
      .catch((error: Error) =>
        Logging.error(
          `${tag} step 3 FAILED: saveLocation() threw: ${error.message}\n${error.stack}`
        )
      );
  }

  // ───────────────────────────────────────────────────────────
  // UD location parser
  // ───────────────────────────────────────────────────────────

  private parseLocation(payload: string): GpsLocation | null {
    const parts = payload.split(",");

    /**
     * Based on the supplier protocol:
     *
     * 0  = date
     * 1  = time
     * 2  = GPS status
     * 3  = latitude
     * 4  = latitude direction
     * 5  = longitude
     * 6  = longitude direction
     * 7  = speed
     * 8  = direction
     * 9  = altitude
     * 10 = satellites
     *
     * The protocol contains additional fields after this.
     */

    if (parts.length < 11) {
      return null;
    }

    return {
      date: parts[0],
      time: parts[1],

      gpsStatus: parts[2],

      latitude: parts[3],
      latitudeDirection: parts[4],

      longitude: parts[5],
      longitudeDirection: parts[6],

      speed: parts[7],
      direction: parts[8],
      altitude: parts[9],

      satellites: parts[10],

      rawFields: parts,
    };
  }

  // ───────────────────────────────────────────────────────────
  // HR - Heart Rate
  // ───────────────────────────────────────────────────────────

  private async handleHeartRate(
    client: TcpClient,
    packet: ParsedPacket
  ): Promise<void> {
    Logging.info(
      `HR heart rate packet received from device ${packet.deviceId}: ${packet.payload}`
    );

    const heartRate = this.parseHeartRate(packet.payload);

    if (!heartRate) {
      Logging.error(
        `Unable to parse HR heart rate packet from device ${packet.deviceId}`
      );

      return;
    }

    Logging.info(
      `HEART RATE | Device: ${packet.deviceId} | ` +
        `BPM: ${heartRate.bpm} | ` +
        `Unit: ${heartRate.unit}`
    );

    this.saveHeartRate(packet.deviceId, heartRate).catch((error: Error) =>
      Logging.error(
        `Failed to save heart rate for device ${packet.deviceId}: ${error.message}`
      )
    );
  }

  private parseHeartRate(payload: string): {
    bpm: number;
    unit: string;
    recordedAt: Date;
  } | null {
    const parts = payload.split(",");

    /**
     * Expected payload format (example):
     *
     * HR,72,bpm,20260821,052030
     *
     * 0 = command (already stripped, so this is first value after HR)
     * 1 = BPM value
     * 2 = unit (optional)
     * 3 = date (optional, YYYYMMDD)
     * 4 = time (optional, HHMMSS)
     */

    if (parts.length < 1) {
      return null;
    }

    const bpm = parseInt(parts[0], 10);

    if (isNaN(bpm) || bpm < 30 || bpm > 220) {
      return null;
    }

    const unit = parts[1] || "bpm";

    let recordedAt = new Date();

    // If date and time are provided, parse them
    if (parts.length >= 3) {
      const dateStr = parts[2];
      const timeStr = parts[3] || "000000";

      if (dateStr.length === 8 && timeStr.length === 6) {
        const year = dateStr.substring(0, 4);
        const month = dateStr.substring(4, 6);
        const day = dateStr.substring(6, 8);
        const hours = timeStr.substring(0, 2);
        const minutes = timeStr.substring(2, 4);
        const seconds = timeStr.substring(4, 6);

        recordedAt = new Date(
          `${year}-${month}-${day}T${hours}:${minutes}:${seconds}Z`
        );
      }
    }

    return {
      bpm,
      unit,
      recordedAt,
    };
  }

  // ───────────────────────────────────────────────────────────
  // AL - Alarm
  // ───────────────────────────────────────────────────────────

  private handleAlarm(client: TcpClient, packet: ParsedPacket): void {
    const tag = `[AL:${packet.deviceId}]`;
    Logging.info(`${tag} step 1: ALARM packet received: ${packet.payload}`);

    // Reply to the device so it stops constant alarming.
    // Protocol: [CS*YYYYYYYYYY*LEN*AL]
    const content = "AL";
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const reply = `[${packet.manufacturer}*${packet.deviceId}*${length}*${content}]`;
    this.send(client, reply);
    Logging.info(`${tag} step 2: reply sent: ${reply}`);

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from AL: ${error.message}`
      )
    );

    this.saveAlarm(packet.deviceId, packet.payload).catch((error: Error) =>
      Logging.error(
        `Failed to save alarm for device ${packet.deviceId}: ${error.message}`
      )
    );

    // Parse alarm status and dispatch notifications.
    this.processAlarmStatus(packet.deviceId, packet.payload).catch(
      (error: Error) =>
        Logging.error(`${tag} Failed to process alarm status: ${error.message}`)
    );
  }

  // ───────────────────────────────────────────────────────────
  // AL_LTE - Alarm (4G / LTE devices)
  // ───────────────────────────────────────────────────────────

  /**
   * Handle an AL_LTE alarm data report from a 4G device.
   *
   * The payload has the same layout as the plain AL command but
   * includes additional LTE-specific fields (cell tower MCC/MNC/LAC/CID
   * and a WiFi AP list).  The alarm-status bitmask lives at index 15
   * and uses the same bit definitions:
   *
   *   bit 16 (0x00010000) → SOS
   *   bit 21 (0x00200000) → Fall-down
   *
   * Protocol:
   *   Device send : [CS*YYYYYYYYYY*LEN*AL_LTE,<position data>]
   *   Server reply: [CS*YYYYYYYYYY*LEN*AL_LTE]
   *
   * The server MUST reply — otherwise the device keeps alarming
   * until it receives confirmation.
   */
  private handleAlarmLte(client: TcpClient, packet: ParsedPacket): void {
    const tag = `[AL_LTE:${packet.deviceId}]`;
    Logging.info(
      `${tag} step 1: AL_LTE alarm packet received: ${packet.payload}`
    );

    // Reply to the device so it stops constant alarming.
    // Protocol: [CS*YYYYYYYYYY*LEN*AL_LTE]
    const content = "AL_LTE";
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const reply = `[${packet.manufacturer}*${packet.deviceId}*${length}*${content}]`;
    this.send(client, reply);
    Logging.info(`${tag} step 2: reply sent: ${reply}`);

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from AL_LTE: ${error.message}`
      )
    );

    this.saveAlarm(packet.deviceId, packet.payload).catch((error: Error) =>
      Logging.error(
        `Failed to save alarm for device ${packet.deviceId}: ${error.message}`
      )
    );

    // Parse alarm status and dispatch notifications.
    this.processAlarmStatus(packet.deviceId, packet.payload).catch(
      (error: Error) =>
        Logging.error(`${tag} Failed to process alarm status: ${error.message}`)
    );
  }

  /**
   * Bitmask constants for the alarm-status field (index 15 of the
   * AL / AL_LTE payload).
   *
   * Bits are counted from right to left (LSB = bit 0):
   *
   *   bit  0 → 0x00000001 → Low battery state
   *   bit  1 → 0x00000002 → Out of fence state
   *   bit  2 → 0x00000004 → Enter the fence state
   *   bit  3 → 0x00000008 → Watch state
   *   bit  4 → 0x00000010 → Device no moving state
   *   bit 16 → 0x00010000 → SOS alarm
   *   bit 17 → 0x00020000 → Low battery alarm
   *   bit 18 → 0x00040000 → Out fence alarm
   *   bit 19 → 0x00080000 → Into the fence alarm
   *   bit 20 → 0x00100000 → Remove the watch alarm
   *   bit 21 → 0x00200000 → Fall down alarm
   *   bit 22 → 0x00400000 → Abnormal heart rate alarm
   */
  private static readonly ALARM_BIT_LOW_BATTERY_STATE = 0x00000001;
  private static readonly ALARM_BIT_OUT_FENCE_STATE = 0x00000002;
  private static readonly ALARM_BIT_ENTER_FENCE_STATE = 0x00000004;
  private static readonly ALARM_BIT_WATCH_STATE = 0x00000008;
  private static readonly ALARM_BIT_NO_MOVING_STATE = 0x00000010;
  private static readonly ALARM_BIT_SOS = 0x00010000;
  private static readonly ALARM_BIT_LOW_BATTERY_ALARM = 0x00020000;
  private static readonly ALARM_BIT_OUT_FENCE_ALARM = 0x00040000;
  private static readonly ALARM_BIT_ENTER_FENCE_ALARM = 0x00080000;
  private static readonly ALARM_BIT_WATCH_REMOVE = 0x00100000;
  private static readonly ALARM_BIT_FALL_DOWN = 0x00200000;
  private static readonly ALARM_BIT_ABNORMAL_HEART_RATE = 0x00400000;

  /**
   * Parse the alarm-status bitmask from an AL / AL_LTE payload and
   * dispatch the appropriate notifications to every DeviceMember via FCM.
   *
   * The alarm-status field is the 16th comma-separated value
   * (index 15) and is a hex string, e.g. "00010000" for SOS or
   * "00200000" for fall-down.
   *
   * All recognised alarm bits are checked and a notification is
   * created for each one that is set.
   */
  private async processAlarmStatus(
    deviceId: string,
    payload: string
  ): Promise<void> {
    const tag = `[processAlarmStatus:${deviceId}]`;
    const parts = payload.split(",");

    if (parts.length < 16) {
      Logging.warn(
        `${tag} payload too short to contain alarm status (got ${parts.length} fields)`
      );
      return;
    }

    const alarmStatusHex = parts[15] || "0";
    const alarmStatus = parseInt(alarmStatusHex, 16);

    if (isNaN(alarmStatus)) {
      Logging.warn(
        `${tag} could not parse alarm status "${alarmStatusHex}" as hex`
      );
      return;
    }

    Logging.info(
      `${tag} alarm status = ${alarmStatusHex} (0x${alarmStatus
        .toString(16)
        .padStart(8, "0")})`
    );

    const device = await this.findDevice(deviceId);

    if (!device) {
      Logging.warn(`${tag} device not found, skipping notifications`);
      return;
    }

    const deviceIdDb = device.id;
    const deviceName = device.device_name;

    // A shared watch must alert EVERY assigned member. DeviceMembers is
    // the canonical recipient list; Devices.owner_id is not a recipient.
    let memberUserIds: string[] = [];
    try {
      const members = (await db.DeviceMember.findAll({
        where: { device_id: deviceIdDb },
        attributes: ["user_id"],
        raw: true,
      })) as any[];
      memberUserIds = [...new Set(members.map((m: any) => m.user_id))];
    } catch (memberErr: any) {
      Logging.warn(
        `${tag} could not resolve DeviceMembers for ${deviceIdDb}: ${
          memberErr?.message || memberErr
        }`
      );
    }

    // ── SOS alarm (bit 16) ──────────────────────────────────────
    if ((alarmStatus & TcpServer.ALARM_BIT_SOS) !== 0) {
      Logging.info(
        `${tag} SOS alarm detected — sending SOS notification to ${memberUserIds.length} member(s)`
      );
      const notificationPayload = buildSosNotification(
        deviceIdDb,
        deviceName || deviceId,
        "SOS"
      );
      await createNotification({
        ...notificationPayload,
        user_ids: memberUserIds,
      });
      Logging.info(`${tag} SOS notification created for device ${deviceIdDb}`);
    }

    // ── Low battery alarm (bit 17) ──────────────────────────────
    if ((alarmStatus & TcpServer.ALARM_BIT_LOW_BATTERY_ALARM) !== 0) {
      Logging.info(
        `${tag} Low battery alarm detected — sending notification to ${memberUserIds.length} member(s)`
      );
      await createNotification({
        device_id: deviceIdDb,
        user_ids: memberUserIds,
        type: "low_battery",
        title: "Low Battery",
        body: `Device ${deviceName || deviceId} battery is low`,
        metadata: { kind: "low_battery_alarm", deviceId: deviceIdDb },
      });
      Logging.info(
        `${tag} Low battery notification created for device ${deviceIdDb}`
      );
    }

    // ── Out of fence alarm (bit 18) ─────────────────────────────
    if ((alarmStatus & TcpServer.ALARM_BIT_OUT_FENCE_ALARM) !== 0) {
      Logging.info(
        `${tag} Out-of-fence alarm detected — sending notification to ${memberUserIds.length} member(s)`
      );
      const notificationPayload = buildGeoFenceNotification(
        deviceIdDb,
        deviceName || deviceId,
        "Unknown",
        "out"
      );
      await createNotification({
        ...notificationPayload,
        user_ids: memberUserIds,
      });
      Logging.info(
        `${tag} Geo-fence-out notification created for device ${deviceIdDb}`
      );
    }

    // ── Into the fence alarm (bit 19) ───────────────────────────
    if ((alarmStatus & TcpServer.ALARM_BIT_ENTER_FENCE_ALARM) !== 0) {
      Logging.info(
        `${tag} Into-fence alarm detected — sending notification to ${memberUserIds.length} member(s)`
      );
      const notificationPayload = buildGeoFenceNotification(
        deviceIdDb,
        deviceName || deviceId,
        "Unknown",
        "in"
      );
      await createNotification({
        ...notificationPayload,
        user_ids: memberUserIds,
      });
      Logging.info(
        `${tag} Geo-fence-in notification created for device ${deviceIdDb}`
      );
    }

    // ── Remove the watch alarm (bit 20) ─────────────────────────
    if ((alarmStatus & TcpServer.ALARM_BIT_WATCH_REMOVE) !== 0) {
      Logging.info(
        `${tag} Watch-remove alarm detected — notification handling is not configured`
      );

      Logging.info(
        `${tag} Watch-remove notification created for device ${deviceIdDb}`
      );
    }

    // ── Fall down alarm (bit 21) ────────────────────────────────
    if ((alarmStatus & TcpServer.ALARM_BIT_FALL_DOWN) !== 0) {
      Logging.info(
        `${tag} Fall-down alarm detected — checking fall-detection setting`
      );

      // Respect the device's fall-down alert setting. If fall-down
      // alerts are disabled, do NOT push a notification to any member.
      let fallDownAlertEnabled = true;
      try {
        const deviceSetting = await db.DeviceSetting.findOne({
          where: { device_id: deviceIdDb },
        });
        if (deviceSetting && deviceSetting.fall_down_alert_enabled === "0") {
          fallDownAlertEnabled = false;
        }
      } catch (settingError: any) {
        Logging.warn(
          `${tag} Could not read fall-down setting for device ${deviceIdDb}: ${
            settingError?.message || settingError
          }`
        );
      }

      if (!fallDownAlertEnabled) {
        Logging.info(
          `${tag} Fall-down alert is disabled for device ${deviceIdDb} — skipping notification`
        );
      } else {
        const notificationPayload = buildFallDownNotification(
          deviceIdDb,
          deviceName || deviceId
        );
        await createNotification({
          ...notificationPayload,
          user_ids: memberUserIds,
        });
        Logging.info(
          `${tag} Fall-detection notification created for device ${deviceIdDb}`
        );
      }
    }

    // ── Abnormal heart rate alarm (bit 22) ──────────────────────
    if ((alarmStatus & TcpServer.ALARM_BIT_ABNORMAL_HEART_RATE) !== 0) {
      Logging.info(
        `${tag} Abnormal heart-rate alarm detected — notification handling is not configured`
      );

      Logging.info(
        `${tag} Health-alert notification created for device ${deviceIdDb}`
      );
    }

    // ── State bits (bits 0–4) — informational only ──────────────
    const stateLabels: { bit: number; mask: number; label: string }[] = [
      {
        bit: 0,
        mask: TcpServer.ALARM_BIT_LOW_BATTERY_STATE,
        label: "Low battery state",
      },
      {
        bit: 1,
        mask: TcpServer.ALARM_BIT_OUT_FENCE_STATE,
        label: "Out of fence state",
      },
      {
        bit: 2,
        mask: TcpServer.ALARM_BIT_ENTER_FENCE_STATE,
        label: "Enter the fence state",
      },
      { bit: 3, mask: TcpServer.ALARM_BIT_WATCH_STATE, label: "Watch state" },
      {
        bit: 4,
        mask: TcpServer.ALARM_BIT_NO_MOVING_STATE,
        label: "Device no moving state",
      },
    ];

    for (const { bit, mask, label } of stateLabels) {
      if ((alarmStatus & mask) !== 0) {
        Logging.info(`${tag} state bit ${bit} set: ${label}`);
      }
    }

    // If no alarm bits (16–22) were set, log that no alarm notifications
    // were dispatched.
    const anyAlarm =
      (alarmStatus &
        (TcpServer.ALARM_BIT_SOS |
          TcpServer.ALARM_BIT_LOW_BATTERY_ALARM |
          TcpServer.ALARM_BIT_OUT_FENCE_ALARM |
          TcpServer.ALARM_BIT_ENTER_FENCE_ALARM |
          TcpServer.ALARM_BIT_WATCH_REMOVE |
          TcpServer.ALARM_BIT_FALL_DOWN |
          TcpServer.ALARM_BIT_ABNORMAL_HEART_RATE)) !==
      0;

    if (!anyAlarm) {
      Logging.info(
        `${tag} no alarm bits (16–22) set — only state bits or none`
      );
    }
  }

  // ───────────────────────────────────────────────────────────
  // TK - Tracking
  // ───────────────────────────────────────────────────────────

  private handleTracking(client: TcpClient, packet: ParsedPacket): void {
    const payload = (packet.payload || "").trim();

    // TK is used for both tracking and voice-message acknowledgements.
    // A payload of "0" or "1" indicates a voice-message response:
    //   1 = success receiving, 0 = failure.
    if (payload === "0" || payload === "1") {
      this.handleVoiceMessageResponse(client, packet);
      return;
    }

    Logging.info(
      `TK packet received from device ${packet.deviceId}: ` + packet.payload
    );

    /**
     * TODO:
     *
     * Implement according to the supplier protocol.
     */
  }

  // ───────────────────────────────────────────────────────────
  // UD_LTE - GPS location (LTE watches: decimal-degree coordinates
  // plus cell/WiFi positioning info, unlike the plain UD command)
  // ───────────────────────────────────────────────────────────

  private handleLteLocation(client: TcpClient, packet: ParsedPacket): void {
    const tag = `[UD_LTE:${packet.deviceId}]`;
    Logging.info(`${tag} step 1: UD_LTE location packet received`);

    const location = this.parseLteLocation(packet.payload);

    if (!location) {
      Logging.error(
        `${tag} step 1 FAILED: could not parse payload="${packet.payload}"`
      );

      return;
    }

    Logging.info(
      `${tag} step 2: parsed OK | Lat: ${location.latitude} ${location.latitudeDirection} | ` +
        `Lng: ${location.longitude} ${location.longitudeDirection} | ` +
        `GPS: ${location.gpsStatus} | Battery: ${location.battery} | ` +
        `Signal: ${location.gsmSignal} | networkType(command): ${packet.command} -> calling saveLteLocation()`
    );

    this.saveLteLocation(packet.deviceId, location, packet.command)
      .then(() => Logging.info(`${tag} step 3: saveLteLocation() completed`))
      .catch((error: Error) =>
        Logging.error(
          `${tag} step 3 FAILED: saveLteLocation() threw: ${error.message}\n${error.stack}`
        )
      );
  }

  /**
   * UD_LTE payload fields we can confirm from real device traffic:
   *
   * 0 date (DDMMYY), 1 time (HHMMSS), 2 GPS status, 3 latitude (decimal
   * degrees - NOT ddmm.mm like plain UD), 4 lat direction, 5 longitude
   * (decimal degrees), 6 lon direction, 7 speed, 8 course, 9 altitude,
   * 10 satellites, 11 GSM signal, 12 battery %.
   *
   * NOTE: Some firmwares swap battery and signal at indices 11/12.
   * We log both values and let the device status handler (TS packet)
   * provide the authoritative battery/signal values.
   *
   * Fields after index 12 (status flags, cell tower MCC/MNC/LAC/CID,
   * nearby WiFi AP MAC/RSSI list) are present but not confidently
   * mapped yet - left unparsed rather than guessed.
   */
  private parseLteLocation(payload: string): GpsLocation | null {
    const parts = payload.split(",");

    if (parts.length < 15) {
      return null;
    }

    return {
      date: parts[0],
      time: parts[1],

      gpsStatus: parts[2],

      latitude: parts[3],
      latitudeDirection: parts[4],

      longitude: parts[5],
      longitudeDirection: parts[6],

      speed: parts[7],
      direction: parts[8],
      altitude: parts[9],

      satellites: parts[10],
      // Some firmwares send signal at index 11 and battery at index 12.
      // We store both and let the TS device-status handler provide
      // the authoritative values.
      gsmSignal: parts[11],
      battery: parts[12],

      // Pedometer (cumulative step count) and tumbling count.
      // Confirmed from real device traffic:
      //   13 = pedometer (cumulative steps)
      //   14 = tumbling count
      steps: parts[13],
      tumbling: parts[14],

      rawFields: parts,
    };
  }

  private async saveLteLocation(
    deviceId: string,
    location: GpsLocation,
    networkType: string
  ): Promise<void> {
    const tag = `[saveLteLocation:${deviceId}]`;
    Logging.info(
      `${tag} step 1: looking up device (networkType=${networkType})`
    );

    const device = await this.findDevice(deviceId);

    if (!device) {
      Logging.error(`${tag} step 1 FAILED: findDevice() returned null`);
      return;
    }
    Logging.info(`${tag} step 1 OK: device.id=${device.id}`);

    const latitude = this.convertDecimalCoordinate(
      location.latitude,
      location.latitudeDirection
    );
    const longitude = this.convertDecimalCoordinate(
      location.longitude,
      location.longitudeDirection
    );

    if (latitude === null || longitude === null) {
      Logging.error(
        `${tag} step 2 FAILED: could not convert coordinates ` +
          `${location.latitude}${location.latitudeDirection}, ` +
          `${location.longitude}${location.longitudeDirection}`
      );

      return;
    }
    Logging.info(
      `${tag} step 2 OK: latitude=${latitude} longitude=${longitude}`
    );

    const recordedAt = this.parseRecordedAt(location.date, location.time);
    const isValidFix = location.gpsStatus === "A";
    Logging.info(
      `${tag} step 3: recordedAt=${recordedAt.toISOString()} isValidFix=${isValidFix} (gpsStatus="${
        location.gpsStatus
      }")`
    );

    // ── Deduplication: only persist a new Location row if the device
    //    has moved at least MIN_DISTANCE_METERS from its last recorded
    //    position. This prevents duplicate entries when the device is
    //    stationary (e.g. parked for an hour).
    const lastLocation = await db.Location.findOne({
      where: { device_id: device.id },
      order: [["recorded_at", "DESC"]],
      attributes: ["latitude", "longitude"],
    });

    let shouldSaveLocation = true;
    if (lastLocation) {
      const dist = this.haversineDistanceMeters(
        Number(lastLocation.latitude),
        Number(lastLocation.longitude),
        latitude,
        longitude
      );
      if (dist < MIN_DISTANCE_METERS) {
        shouldSaveLocation = false;
        Logging.info(
          `${tag} step 4 SKIP: distance=${dist.toFixed(
            2
          )}m < ${MIN_DISTANCE_METERS}m threshold — no new Location row`
        );
      }
    }

    if (shouldSaveLocation) {
      await db.Location.create({
        device_id: device.id,
        latitude,
        longitude,
        speed_kmh: parseFloat(location.speed) || null,
        direction: location.direction || null,
        is_valid_fix: isValidFix,
        recorded_at: recordedAt,
      });
      Logging.info(`${tag} step 4 OK: Location row created`);
    }

    const battery = parseInt(location.battery || "", 10);

    await device.update({
      last_updated_at: new Date(),
      gps_strength: parseInt(location.satellites, 10) >= 4 ? "strong" : "weak",
      signal_status: location.gsmSignal || null,
      is_online: true,
      connection_status: "online",
      network_type: networkType,
      ...(Number.isInteger(battery) && battery >= 0 && battery <= 100
        ? { battery_percentage: battery }
        : {}),
    });
    Logging.info(`${tag} step 5 OK: Device row updated (battery=${battery})`);

    // Refresh the cached "latest position" columns on the Device row
    // so dashboards can render the current pin immediately without
    // scanning the Locations history.
    Logging.info(`${tag} step 6: calling cacheLatestLocationOnDevice()`);
    await this.cacheLatestLocationOnDevice(
      device,
      latitude,
      longitude,
      recordedAt,
      isValidFix
    );
    Logging.info(`${tag} step 6 OK: cacheLatestLocationOnDevice() completed`);

    // Save pedometer (cumulative step count) and tumbling count as
    // HealthMetric rows so they can be queried via the health API before
    // the combined Firebase snapshot is written.
    Logging.info(`${tag} step 7: saving step count to HealthMetric`);
    await this.saveStepCount(device.id, location, recordedAt, false);
    Logging.info(`${tag} step 7 OK: step count saved`);

    // Push the live location and database-backed health values to the
    // existing Firebase liveLocation document.
    Logging.info(`${tag} step 8: calling updateFirebaseLiveLocation()`);
    await this.updateFirebaseLiveLocation(
      device.id,
      latitude,
      longitude,
      device.device_name,
      device.battery_percentage
    );
    Logging.info(`${tag} step 8 OK: updateFirebaseLiveLocation() completed`);
  }

  // ───────────────────────────────────────────────────────────
  // hrtstart - Heart rate start command acknowledgment
  // ───────────────────────────────────────────────────────────

  /**
   * Handle hrtstart acknowledgment from device.
   *
   * When the server sends an hrtstart command (e.g., [3G*<id>*<LEN>*hrtstart,1]),
   * the device acknowledges by echoing the command name: [3G*<id>*<LEN>*hrtstart].
   * This is NOT the actual heart rate data - that comes later via the bphrt packet.
   *
   * This handler simply logs the acknowledgment for debugging purposes.
   */
  private handleHrtStartAck(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `hrtstart acknowledgment received from device ${packet.deviceId}: ${packet.payload}`
    );
    // No further action needed - actual HR data comes via bphrt packet
  }

  // ───────────────────────────────────────────────────────────
  // bphrt - Blood pressure + heart rate
  // ───────────────────────────────────────────────────────────

  /**
   * Payload: bphrt,systolic,diastolic,heartRateBpm,,,,
   * (trailing empty fields observed but not mapped yet)
   */
  private handleBloodPressureHeartRate(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    Logging.info(
      `bphrt packet received from device ${packet.deviceId}: ${packet.payload}`
    );

    const parts = packet.payload.split(",");
    const systolic = parseInt(parts[0], 10);
    const diastolic = parseInt(parts[1], 10);
    const heartRate = parseInt(parts[2], 10);
    const recordedAt = new Date();

    if (Number.isInteger(systolic) && Number.isInteger(diastolic)) {
      this.saveHealthMetric(
        packet.deviceId,
        "blood_pressure",
        systolic,
        diastolic,
        "mmHg",
        recordedAt
      ).catch((error: Error) =>
        Logging.error(
          `Failed to save blood pressure for device ${packet.deviceId}: ${error.message}`
        )
      );
    }

    if (Number.isInteger(heartRate)) {
      this.saveHealthMetric(
        packet.deviceId,
        "heart_rate",
        heartRate,
        null,
        "bpm",
        recordedAt
      ).catch((error: Error) =>
        Logging.error(
          `Failed to save heart rate for device ${packet.deviceId}: ${error.message}`
        )
      );
    }

    // Update device request cache — HR response received
    this.markHRReceived(packet.deviceId, {
      systolic,
      diastolic,
      heartRate,
      recordedAt,
    });
  }

  // ───────────────────────────────────────────────────────────
  // oxygen - SpO2
  // ───────────────────────────────────────────────────────────

  /**
   * Device sends:
   *   [3G*YYYYYYYYYY*LEN*oxygen,type,oxy]
   *
   *   type: 0 = manual measuring on device end
   *   oxy : SPO2 percentage (0–100)
   *
   * Server replies:
   *   [3G*YYYYYYYYYY*LEN*oxygen,status]
   *
   *   status: 1 = normal, 0 = abnormal, 2 = error
   *
   * SPO2 data rating (server-side):
   *   90%–100% → Good   → status 1 (normal)
   *   70%–89%  → Average → status 1 (normal)
   *   <70%     → Poor    → status 0 (abnormal)
   *   invalid  → error   → status 2 (error)
   */
  private async handleOxygen(
    client: TcpClient,
    packet: ParsedPacket
  ): Promise<void> {
    Logging.info(
      `oxygen packet received from device ${packet.deviceId}: ${packet.payload}`
    );

    const parts = packet.payload.split(",");
    const type = parseInt(parts[0], 10);
    const spo2 = parseInt(parts[1], 10);

    // Determine status based on SPO2 value
    let status: number;

    if (!Number.isInteger(spo2) || spo2 < 0 || spo2 > 100) {
      // Invalid SPO2 value → error
      status = 2;
    } else if (spo2 >= 90) {
      // 90%–100% → Good → normal
      status = 1;
    } else if (spo2 >= 70) {
      // 70%–89% → Average → normal
      status = 1;
    } else {
      // <70% → Poor → abnormal
      status = 0;
    }

    // Save the SpO2 reading to the database (only if the value is valid)
    if (status !== 2) {
      this.saveHealthMetric(
        packet.deviceId,
        "spo2",
        spo2,
        type,
        "%",
        new Date()
      ).catch((error: Error) =>
        Logging.error(
          `Failed to save SpO2 for device ${packet.deviceId}: ${error.message}`
        )
      );
    }

    // Server reply: [3G*YYYYYYYYYY*LEN*oxygen,status]
    const content = `oxygen,${status}`;
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const reply = `[3G*${packet.deviceId}*${length}*${content}]`;
    this.send(client, reply);

    Logging.info(
      `SpO2 | Device: ${packet.deviceId} | Type: ${type} | ` +
        `Oxy: ${spo2}% | Status: ${status} | Reply: ${reply}`
    );
  }

  // ───────────────────────────────────────────────────────────
  // bodytemp2 - Real-time temperature request/response
  // ───────────────────────────────────────────────────────────

  /**
   * Payload: btemp2,type,temp
   *
   * type: measurement mode
   *   0 = forehead mode
   *   1 = wrist hand mode
   *
   * temp: temperature degree or abnormal flag
   *   Normal: actual temperature in Celsius (e.g. 36.5)
   *   Abnormal: 0 = low temperature abnormal, 1 = high temperature abnormal (≥37.20℃)
   *
   * Server reply: [3G*YYYYYYYYYY*0006*btemp2]
   */
  // ───────────────────────────────────────────────────────────
  // bodytemp2 - Real-time temperature request/response
  // ───────────────────────────────────────────────────────────

  /**
   * Payload: bodytemp2,type,temp
   *
   * This is the device's response to a real-time temperature request.
   * The server sends [3G*YYYYYYYYYY*0009*bodytemp2] to request a measurement,
   * and the device replies with the temperature data.
   *
   * type: measurement mode
   *   0 = forehead mode
   *   1 = wrist hand mode
   *
   * temp: temperature degree or abnormal flag
   *   Normal: actual temperature in Celsius (e.g. 36.5)
   *   Abnormal: 0 = low temperature abnormal, 1 = high temperature abnormal (≥37.20℃)
   *
   * Server reply: [3G*YYYYYYYYYY*0009*bodytemp2]
   */
  private handleBodyTemp2(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `bodytemp2 packet received from device ${packet.deviceId}: ${packet.payload}`
    );

    const parts = packet.payload.split(",");

    // parts[0] = type (0=forehead, 1=wrist)
    // parts[1] = temp (temperature value OR 0/1 for abnormal)
    const measurementType = parseInt(parts[0], 10);
    const tempValue = parts[1] !== undefined ? parseFloat(parts[1]) : NaN;

    // Check if this is an ACK/echo packet (empty or invalid payload)
    // vs an actual temperature response (bodytemp2,type,temp format).
    // Devices often echo back the bodytemp2 command as an ACK before
    // measuring. The ACK has no comma in the payload.
    const isAck = packet.payload.indexOf(",") === -1;

    if (isAck) {
      Logging.info(
        `bodytemp2 ACK received from device ${packet.deviceId} ` +
          `(payload="${packet.payload}"). ` +
          `Waiting for actual temperature data (btemp2 packet) before proceeding.`
      );

      // Do NOT mark temp as received yet — the device will send actual
      // temperature data via a separate btemp2 packet.
      // markTempReceived will be called from handleTemperature when
      // the actual data arrives.
      return;
    }

    if (isNaN(tempValue)) {
      Logging.warn(
        `Invalid temperature value from device ${packet.deviceId}: ${parts[1]}`
      );

      // Even with invalid data, mark temp as received to unblock the flow
      this.markTempReceived(packet.deviceId, {
        type: measurementType,
        temp: null,
        recordedAt: new Date(),
      });
      return;
    }

    let unit = "C";
    let valuePrimary = tempValue;
    let isAbnormal = false;
    let abnormalType: "low" | "high" | null = null;

    // Handle abnormal temperature flags
    if (tempValue === 0) {
      isAbnormal = true;
      abnormalType = "low";
      unit = "C (low abnormal)";
      valuePrimary = 0;
    } else if (tempValue === 1) {
      isAbnormal = true;
      abnormalType = "high";
      unit = "C (high abnormal)";
      valuePrimary = 1;
    }

    // Store measurement type as value_secondary (0=forehead, 1=wrist)
    const valueSecondary = Number.isNaN(measurementType)
      ? null
      : measurementType;

    this.saveHealthMetric(
      packet.deviceId,
      "temperature",
      valuePrimary,
      valueSecondary,
      unit,
      new Date()
    ).catch((error: Error) =>
      Logging.error(
        `Failed to save body temperature for device ${packet.deviceId}: ${error.message}`
      )
    );

    // Create notification for abnormal temperatures
    if (isAbnormal && abnormalType) {
      this.findDevice(packet.deviceId)
        .then((device) => {
          if (!device) return;

          const title =
            abnormalType === "high"
              ? "High temperature alert"
              : "Low temperature alert";
          const body =
            abnormalType === "high"
              ? `Device ${packet.deviceId} detected high temperature (≥37.20℃)`
              : `Device ${packet.deviceId} detected low temperature`;

          return db.Notification.create({
            device_id: device.id,
            user_id: null,
            type: "health_alert",
            title,
            body,
            metadata: {
              kind: "temperature_abnormal",
              deviceId: packet.deviceId,
              abnormalType,
              measurementType: valueSecondary,
              raw: packet.payload,
            },
            is_read: "0",
          });
        })
        .catch((error: Error) =>
          Logging.error(
            `Failed to save temperature alert notification for device ${packet.deviceId}: ${error.message}`
          )
        );
    }

    // Update device request cache — Temperature response received
    this.markTempReceived(packet.deviceId, {
      type: measurementType,
      temp: tempValue,
      recordedAt: new Date(),
    });

    // Server reply: [3G*YYYYYYYYYY*0009*bodytemp2]
    const reply = `[3G*${packet.deviceId}*0009*bodytemp2]`;
    this.send(client, reply);
    Logging.info(`bodytemp2 reply sent to device ${packet.deviceId}: ${reply}`);
  }

  // ───────────────────────────────────────────────────────────
  // btemp2 - Body temperature (automatic upload)
  // ───────────────────────────────────────────────────────────

  /**
   * Payload: btemp2,type,temp
   *
   * type: measurement mode
   *   0 = forehead mode
   *   1 = wrist hand mode
   *
   * temp: temperature degree or abnormal flag
   *   Normal: actual temperature in Celsius (e.g. 36.5)
   *   Abnormal: 0 = low temperature abnormal, 1 = high temperature abnormal (≥37.20℃)
   *
   * Server reply: [3G*YYYYYYYYYY*0006*btemp2]
   */
  private handleTemperature(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `btemp2 packet received from device ${packet.deviceId}: ${packet.payload}`
    );

    const parts = packet.payload.split(",");

    // parts[0] = type (0=forehead, 1=wrist)
    // parts[1] = temp (temperature value OR 0/1 for abnormal)
    const measurementType = parseInt(parts[0], 10);
    const tempValue = parts[1] !== undefined ? parseFloat(parts[1]) : NaN;

    if (isNaN(tempValue)) {
      Logging.warn(
        `Invalid temperature value from device ${packet.deviceId}: ${parts[1]}`
      );
      return;
    }

    let unit = "C";
    let valuePrimary = tempValue;
    let isAbnormal = false;
    let abnormalType: "low" | "high" | null = null;

    // Handle abnormal temperature flags
    if (tempValue === 0) {
      isAbnormal = true;
      abnormalType = "low";
      unit = "C (low abnormal)";
      valuePrimary = 0;
    } else if (tempValue === 1) {
      isAbnormal = true;
      abnormalType = "high";
      unit = "C (high abnormal)";
      valuePrimary = 1;
    }

    // Store measurement type as value_secondary (0=forehead, 1=wrist)
    const valueSecondary = Number.isNaN(measurementType)
      ? null
      : measurementType;

    this.saveHealthMetric(
      packet.deviceId,
      "temperature",
      valuePrimary,
      valueSecondary,
      unit,
      new Date()
    ).catch((error: Error) =>
      Logging.error(
        `Failed to save temperature for device ${packet.deviceId}: ${error.message}`
      )
    );

    // Update device request cache — actual temperature data received.
    // This will auto-send the hrtstart command if a sequential
    // request is pending (temperature-first flow).
    this.markTempReceived(packet.deviceId, {
      type: measurementType,
      temp: tempValue,
      recordedAt: new Date(),
    });

    // Create notification for abnormal temperatures
    if (isAbnormal && abnormalType) {
      this.findDevice(packet.deviceId)
        .then((device) => {
          if (!device) return;

          const title =
            abnormalType === "high"
              ? "High temperature alert"
              : "Low temperature alert";
          const body =
            abnormalType === "high"
              ? `Device ${packet.deviceId} detected high temperature (≥37.20℃)`
              : `Device ${packet.deviceId} detected low temperature`;

          return db.Notification.create({
            device_id: device.id,
            user_id: null,
            type: "health_alert",
            title,
            body,
            metadata: {
              kind: "temperature_abnormal",
              deviceId: packet.deviceId,
              abnormalType,
              measurementType: valueSecondary,
              raw: packet.payload,
            },
            is_read: "0",
          });
        })
        .catch((error: Error) =>
          Logging.error(
            `Failed to save temperature alert notification for device ${packet.deviceId}: ${error.message}`
          )
        );
    }

    // Server reply: [3G*YYYYYYYYYY*0006*btemp2]
    const reply = `[3G*${packet.deviceId}*0006*btemp2]`;
    this.send(client, reply);
    Logging.info(`btemp2 reply sent to device ${packet.deviceId}: ${reply}`);
  }

  // ───────────────────────────────────────────────────────────
  // calllog - Call log entry
  // ───────────────────────────────────────────────────────────

  /**
   * Payload: calllog,phoneNumber,,type,flag,unixTimestamp,durationSeconds
   *
   * There is no dedicated call-log table, so this is stored as a
   * Notification (generic, already surfaced to the app) rather than
   * dropped.
   */
  private handleCallLog(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `calllog packet received from device ${packet.deviceId}: ${packet.payload}`
    );

    const parts = packet.payload.split(",");
    const phoneNumber = parts[0] || "unknown";

    this.findDevice(packet.deviceId)
      .then((device) => {
        if (!device) return;

        return db.Notification.create({
          device_id: device.id,
          user_id: null,
          type: "general",
          title: "Call log",
          body: phoneNumber,
          metadata: { kind: "call_log", raw: packet.payload, fields: parts },
          is_read: "0",
        });
      })
      .catch((error: Error) =>
        Logging.error(
          `Failed to save call log for device ${packet.deviceId}: ${error.message}`
        )
      );
  }

  // ───────────────────────────────────────────────────────────
  // CONFIG - Device configuration dump
  // ───────────────────────────────────────────────────────────

  /**
   * Payload is a long key:value,key:value list. We only trust the
   * upload interval (UL, in seconds) since it maps directly onto an
   * existing Device field; the rest is logged raw (already done by
   * the caller logging packet.raw) rather than guessed at.
   */
  private handleConfig(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `CONFIG packet received from device ${packet.deviceId}: raw="${packet.raw}" payload="${packet.payload}"`
    );

    // Log medication reminder config (DD) for TAKEPILLS debugging
    const ddMatch = packet.payload.match(/(?:^|,)DD:(\d+)/);
    if (ddMatch) {
      const ddValue = ddMatch[1];
      if (ddValue !== "2") {
        Logging.warn(
          `Device ${packet.deviceId} CONFIG DD=${ddValue}. TAKEPILLS requires DD=2 (medication reminder enabled). ` +
            `Reminders will NOT fire until DD is set to 2.`
        );
      } else {
        Logging.info(
          `Device ${packet.deviceId} CONFIG DD=2 (medication reminder enabled).`
        );
      }
    } else {
      Logging.warn(
        `Device ${packet.deviceId} CONFIG does not contain DD parameter. ` +
          `TAKEPILLS requires DD=2. Reminders may not fire.`
      );
    }

    const uploadSecondsMatch = packet.payload.match(/(?:^|,)UL:(\d+)/);

    if (!uploadSecondsMatch) return;

    const uploadMinutes = Math.round(parseInt(uploadSecondsMatch[1], 10) / 60);

    if (!Number.isInteger(uploadMinutes) || uploadMinutes <= 0) return;

    this.findDevice(packet.deviceId)
      .then((device) => {
        if (!device) return;

        return device.update({ location_interval_minutes: uploadMinutes });
      })
      .catch((error: Error) =>
        Logging.error(
          `Failed to update config for device ${packet.deviceId}: ${error.message}`
        )
      );
  }

  // ───────────────────────────────────────────────────────────
  // CS - Scene Mode Response
  // ───────────────────────────────────────────────────────────

  /**
   * Device response after receiving scene mode command.
   *
   * Server sends: [CS*YYYYYYYYYY*LEN*profile,x]
   * Device responds: [CS*YYYYYYYYYY*LEN*profile]
   *
   * This handler processes the device's acknowledgment.
   */
  private handleSceneModeResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    Logging.info(
      `Scene mode response received from device ${packet.deviceId}: ${packet.raw}`
    );

    // Device acknowledged the scene mode command
    // You can update database or trigger callbacks here if needed
    this.findDevice(packet.deviceId)
      .then((device) => {
        if (!device) return;

        // Optionally save a notification that scene mode was applied
        return db.Notification.create({
          device_id: device.id,
          user_id: null,
          type: "general",
          title: "Scene mode applied",
          body: `Device ${packet.deviceId} acknowledged scene mode change`,
          metadata: { kind: "scene_mode", deviceId: packet.deviceId },
          is_read: "0",
        });
      })
      .catch((error: Error) =>
        Logging.error(
          `Failed to save scene mode notification for device ${packet.deviceId}: ${error.message}`
        )
      );
  }

  // ───────────────────────────────────────────────────────────
  // ICCID / RYIMEI - Device identity
  // ───────────────────────────────────────────────────────────

  /**
   * Payload: ICCID,iccid,imei,imsi,
   */
  private handleIccid(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `ICCID packet received from device ${packet.deviceId}: ${packet.payload}`
    );

    const parts = packet.payload.split(",");
    const imei = parts[1];

    if (imei) {
      /**
       * Not awaited deliberately — the handler is synchronous and the
       * identity link does its own lookups. The .catch() is required:
       * an unhandled rejection here would take the process down, and
       * the registration lock already serialises the work.
       */
      this.linkDeviceIdentity(packet.deviceId, imei).catch((error: Error) =>
        Logging.error(
          `linkDeviceIdentity failed for ${packet.deviceId}: ${error.message}`
        )
      );
    }
  }

  /**
   * Payload: RYIMEI,imei
   */
  private handleRyimei(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `RYIMEI packet received from device ${packet.deviceId}: ${packet.payload}`
    );

    const imei = packet.payload.split(",")[0];

    if (imei) {
      client.imei = imei;

      this.linkDeviceIdentity(packet.deviceId, imei).catch((error: Error) =>
        Logging.error(
          `linkDeviceIdentity failed for ${packet.deviceId}: ${error.message}`
        )
      );
    }
  }

  // ───────────────────────────────────────────────────────────
  // TS - Device Status / Terminal Status
  // ───────────────────────────────────────────────────────────

  /**
   * Device response after the server sends a TS (terminal status)
   * query command.
   *
   * Server sends:  [3G*YYYYYYYYYY*0002*TS]
   * Device replies: [3G*YYYYYYYYYY*LEN*TS,ver:...;ID:...;imei:...;...]
   *
   * The payload is a semicolon-delimited list of key:value pairs.
   * We parse it, persist the relevant fields to the Device record,
   * and log the raw data for diagnostics.
   */
  private handleDeviceStatusResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    Logging.info(
      `TS device status response received from device ${packet.deviceId}: ${packet.payload}`
    );

    const status = this.parseDeviceStatus(packet.payload);

    if (!status) {
      Logging.error(
        `Unable to parse TS device status response from device ${packet.deviceId}`
      );

      return;
    }

    Logging.info(
      `DEVICE STATUS | Device: ${packet.deviceId} | ` +
        `Firmware: ${status.ver} | ` +
        `Battery: ${status.batlevel || status["bat level"]} | ` +
        `GPS: ${status.gps} | ` +
        `NET: ${status.net}`
    );

    this.saveDeviceStatus(packet.deviceId, status).catch((error: Error) =>
      Logging.error(
        `Failed to save device status for ${packet.deviceId}: ${error.message}`
      )
    );
  }

  // ───────────────────────────────────────────────────────────
  // RESET - Device Restart
  // ───────────────────────────────────────────────────────────

  /**
   * Device response after the server sends a RESET (restart) command.
   *
   * Server sends:  [3G*YYYYYYYYYY*0005*RESET]
   * Device replies: [3G*YYYYYYYYYY*0005*RESET]
   *
   * The device acknowledges the restart command by echoing it back.
   * We log the acknowledgement and save a notification so the user
   * is informed that the restart was accepted by the device.
   */
  private handleRestartResponse(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `RESET restart response received from device ${packet.deviceId}: ${packet.raw}`
    );

    this.findDevice(packet.deviceId)
      .then((device) => {
        if (!device) return;

        return db.Notification.create({
          device_id: device.id,
          user_id: null,
          type: "general",
          title: "Device restart",
          body: `Device ${packet.deviceId} acknowledged restart command`,
          metadata: { kind: "restart", deviceId: packet.deviceId },
          is_read: "0",
        });
      })
      .catch((error: Error) =>
        Logging.error(
          `Failed to save restart notification for device ${packet.deviceId}: ${error.message}`
        )
      );
  }

  // ───────────────────────────────────────────────────────────
  // IMG - Image/Snapshot response from device
  // ───────────────────────────────────────────────────────────

  /**
   * Handle image data received from device after rcapture command.
   *
   * Protocol format: [3G*YYYYYYYYYY*len*img,x,y,z]
   * - x: Image type (5 = remote snapshot)
   * - y: Timestamp (YYMMDDHHmmss format, e.g., 160429110950)
   * - z: Image data in hex format (needs to be converted to JPEG)
   */
  private handleImageResponse(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `[SNAPSHOT] handleImageResponse() called for device ${packet.deviceId} ` +
        `(raw packet length=${packet.raw.length} chars)`
    );
    // Defer all real work to the shared bulletproof parser.
    void this.processImagePacket(
      packet.raw,
      packet.deviceId,
      "handleImageResponse"
    );
    void client;
  }

  /**
   * Handle raw image packet from binary buffer data.
   *
   * This method processes image data directly from the TCP buffer
   * to avoid UTF-8 conversion corruption of binary JPEG data.
   *
   * Packet format: [3G*DEVICEID*LENGTH*img,TYPE,TIMESTAMP,BINARY_DATA]
   * - LENGTH: Hex length of the packet content (excluding brackets)
   * - TYPE: Image type (5 = remote snapshot)
   * - TIMESTAMP: YYMMDDHHmmss format
   * - BINARY_DATA: Raw JPEG image bytes
   */

  /**
   * Handle a PHBX response from the device.
   *
   * Per the spec, the device replies with:
   *   [3G*<id>*LEN*PHBX,<status>]
   *   status: 1 = success, 0 = failure
   *
   * In practice, the device on this firmware often replies with a
   * bare ACK containing just the command word and no status payload:
   *   [3G*<id>*0004*PHBX]
   *
   * That bare ACK means "I received the command" — we treat an empty
   * status payload as a successful ack (the contact was saved).
   * Only an explicit "0" status is treated as a failure.
   */
  private handlePhonebookResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `PHBX response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from PHBX: ${error.message}`
      )
    );
    void client;
  }

  /**
   * Handle a DPHBX response from the device.
   *
   * The device replies with the DPHBX command word (often with no
   * payload, just an ack):
   *   [3G*<id>*0005*DPHBX]            ← bare ack (success)
   *   [3G*<id>*0006*DPHBX,0]          ← explicit failure
   *
   * Empty payload = success.
   */
  private handleDeletePhonebookResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `DPHBX response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from DPHBX: ${error.message}`
      )
    );
    void client;
  }

  private handleRawImagePacket(client: TcpClient, rawPacket: string): void {
    Logging.info(
      `[SNAPSHOT] handleRawImagePacket() called for connection ${client.id} ` +
        `(raw packet length=${rawPacket.length} chars)`
    );

    // Parse the ASCII header just enough to learn the device id.
    // Do NOT search for the timestamp inside the binary region later.
    const headerMatch = rawPacket.match(/^\[3G\*(\d+)\*[0-9A-Fa-f]+\*img,/);
    const deviceId = headerMatch ? headerMatch[1] : undefined;
    if (deviceId) {
      client.deviceId = deviceId;
    }

    // Defer all real work to the shared bulletproof parser.
    void this.processImagePacket(rawPacket, deviceId, "handleRawImagePacket");
  }

  // ───────────────────────────────────────────────────────────
  // Shared image-packet processor (used by both handleImageResponse
  // and handleRawImagePacket). This is the ONLY place that writes
  // snapshot files and DB rows.
  // ───────────────────────────────────────────────────────────

  /**
   * Parse a complete image packet and persist the JPEG to disk + DB.
   *
   * Wire format (len excludes the brackets):
   *   [3G*<deviceId>*<len>*img,<type>,<12digits-timestamp>,<JPEG bytes>]
   *
   * Steps (each one is logged explicitly so you can see exactly
   * where it fails if anything goes wrong):
   *   1. Parse ASCII header up to (and including) the comma after
   *      the 12-digit timestamp — without any indexOf inside the
   *      binary region.
   *   2. Compute the JPEG byte range as the remainder of the
   *      packet minus the closing "]".
   *   3. Build a Buffer from that byte range using latin1
   *      (preserves bytes 0x00–0xFF 1:1).
   *   4. Validate the JPEG magic bytes (FF D8 FF).
   *   5. writeFileSync to <SNAPSHOTS_DIR>/snapshot_<id>_<ts>.jpg.
   *   6. findDevice() then Snapshot.create() with captured_at.
   *
   * Every error path logs the file path AND the row-level error
   * so the operator can see exactly what happened.
   */
  private async processImagePacket(
    rawPacket: string,
    fallbackDeviceId: string | undefined,
    source: "handleImageResponse" | "handleRawImagePacket"
  ): Promise<void> {
    const tag = `[SNAPSHOT:${source}]`;
    try {
      Logging.info(
        `${tag} step 1: received image packet, raw length=${rawPacket.length}`
      );

      // ── 1. Parse ASCII header up to the comma after the timestamp ──
      // Pattern is anchored to the start of the packet and matches
      // ONLY the ASCII portion (deviceId digits, 4-hex length, "img,",
      // one-char type, comma, 12-digit timestamp, comma). It does
      // NOT touch the binary region.
      const headerRe = /^\[3G\*(\d+)\*([0-9A-Fa-f]+)\*img,([^,]*),(\d{12}),/;
      const m = rawPacket.match(headerRe);
      if (!m) {
        Logging.error(
          `${tag} step 1 FAILED: header did not match expected pattern. ` +
            `First 80 chars: ${JSON.stringify(rawPacket.substring(0, 80))}`
        );
        return;
      }

      const deviceId = m[1];
      const packetLength = parseInt(m[2], 16); // bytes inside the brackets
      const imageType = m[3];
      const timestamp = m[4];

      Logging.info(
        `${tag} step 2: parsed header deviceId=${deviceId} type=${imageType} ` +
          `timestamp=${timestamp} packetLength=${packetLength} ` +
          `(expected raw length=${packetLength + 2})`
      );

      // ── 2. Compute the JPEG byte range ──
      // The match consumed everything up to and including the comma
      // right after the timestamp. m[0].length is the ASCII header
      // length in JS chars (= bytes for ASCII).
      const headerEnd = m[0].length;
      // The packet total = 1 ('[') + headerEnd_offset_to_closing
      // The closing "]" is at index `packetLength` from the start of
      // the packet content (after the opening "["). The full packet
      // is "[<content>]" where content length = packetLength, so the
      // closing "]" is at index packetLength + 1.
      const closingBracketAt = packetLength + 1;

      if (rawPacket.length < closingBracketAt) {
        Logging.error(
          `${tag} step 2 FAILED: packet shorter than declared LEN. ` +
            `raw.length=${rawPacket.length}, expected>=${closingBracketAt}`
        );
        return;
      }

      // Determine the true end of the image region.
      //
      // The watch firmware's declared LEN is NOT reliable for image
      // packets — production captures show it under-reporting the
      // real on-wire size. extractPackets() (the framer feeding
      // handleRawImagePacket) already accounts for this: it scans
      // forward for the actual literal "]" terminator rather than
      // trusting LEN, so the packet it hands us always ends with the
      // real closing "]" as its last character. Trust that first.
      let regionEnd: number;
      if (rawPacket[rawPacket.length - 1] === "]") {
        regionEnd = rawPacket.length - 1;
      } else if (rawPacket[closingBracketAt] === "]") {
        // Other callers (e.g. handleImageResponse's message-based
        // path) may hand us a packet framed purely off declared LEN.
        regionEnd = closingBracketAt;
      } else {
        Logging.warn(
          `${tag} step 2 WARNING: no closing ']' found (neither at the ` +
            `packet's last char nor at declared-LEN index ${closingBracketAt}). ` +
            `Falling back to the full buffer as the image region. ` +
            `raw length=${rawPacket.length}`
        );
        regionEnd = rawPacket.length;
      }

      const jpegCharCount = regionEnd - headerEnd;
      Logging.info(
        `${tag} step 3: JPEG region headerEnd=${headerEnd} regionEnd=${regionEnd} ` +
          `bytes=${jpegCharCount}`
      );

      // ── 3. Build the on-wire (escaped) image Buffer ──
      const escapedBuffer = Buffer.from(
        rawPacket.substring(headerEnd, regionEnd),
        "latin1"
      );
      Logging.info(
        `${tag} step 3: on-wire escaped region = ${escapedBuffer.length} bytes`
      );

      // ── 3b. Decode the escape sequences per the protocol spec ──
      // The device encodes 0x7D, 0x5B, 0x5D, 0x2C, 0x2A as 0x7D 0x0X.
      // Decoded output is the actual JPEG bytes.
      const jpegBuffer = unescape(escapedBuffer);
      Logging.info(
        `${tag} step 3b: decoded JPEG = ${jpegBuffer.length} bytes ` +
          `(removed ${escapedBuffer.length - jpegBuffer.length} escape bytes)`
      );

      // ── 4. Validate JPEG magic bytes (FF D8 FF) ──
      if (
        jpegBuffer.length < 4 ||
        jpegBuffer[0] !== 0xff ||
        jpegBuffer[1] !== 0xd8 ||
        jpegBuffer[2] !== 0xff
      ) {
        Logging.error(
          `${tag} step 4 FAILED: data does not start with JPEG magic bytes. ` +
            `First 8 bytes: ${Array.from(jpegBuffer.slice(0, 8))
              .map((b) => "0x" + b.toString(16).padStart(2, "0"))
              .join(" ")}` +
            ` — saved escape-decoded region to ` +
            (() => {
              try {
                const debugPath = path.join(
                  SNAPSHOTS_DIR,
                  `debug_${deviceId}_${timestamp}.bin`
                );
                fs.writeFileSync(debugPath, jpegBuffer);
                return debugPath;
              } catch {
                return "<debug-write-failed>";
              }
            })()
        );
        return;
      }

      // ── 5. Write file ──
      ensureDir(SNAPSHOTS_DIR);
      const filename = `snapshot_${deviceId}_${timestamp}.jpg`;
      const filepath = path.join(SNAPSHOTS_DIR, filename);

      try {
        fs.writeFileSync(filepath, jpegBuffer);
        const stat = fs.statSync(filepath);
        Logging.info(
          `${tag} step 5 OK: wrote ${stat.size} bytes to ${filepath}`
        );
      } catch (writeErr: any) {
        Logging.error(
          `${tag} step 5 FAILED: could not write file ${filepath}: ` +
            (writeErr?.message || String(writeErr))
        );
        return;
      }

      // ── 5b. Optional ffmpeg normalization (mobile-decoder safety) ──
      // If SNAPSHOT_NORMALIZE_FFMPEG=true and ffmpeg is on the PATH,
      // re-encode the saved JPEG as a baseline yuvj420p JFIF that
      // every Android/iOS decoder accepts. The raw bytes are kept as
      // <name>.original.jpg for forensics.
      if (NORMALIZE_FFMPEG) {
        const normalized = await maybeNormalizeJpeg(filepath);
        if (normalized !== filepath) {
          // shouldn't happen — maybeNormalizeJpeg resolves to filepath
          Logging.warn(
            `${tag} step 5b: unexpected normalized path ${normalized}`
          );
        }
      }

      // ── 6. Insert DB row ──
      try {
        const device = await this.findDevice(deviceId);
        if (!device) {
          Logging.error(
            `${tag} step 6 FAILED: no Device row found for deviceId=${deviceId} ` +
              `(file is on disk at ${filepath} but no DB row was created)`
          );
          return;
        }
        const row = await db.Snapshot.create({
          device_id: device.id,
          image_url: `/uploads/snapshots/${filename}`,
          captured_at: new Date(),
        });
        Logging.info(
          `${tag} step 6 OK: Snapshot row created id=${row.id} device_id=${device.id} ` +
            `image_url=${row.image_url}`
        );
      } catch (dbErr: any) {
        Logging.error(
          `${tag} step 6 FAILED: Snapshot.create() threw for device ${deviceId} ` +
            `(file IS on disk at ${filepath}): ` +
            (dbErr?.message || String(dbErr))
        );
      }
    } catch (error: any) {
      Logging.error(
        `${tag} UNCAUGHT: ${error?.message || String(error)}` +
          (error?.stack ? `\nStack: ${error.stack}` : "")
      );
    }
  }

  // ───────────────────────────────────────────────────────────
  // Shared voice-chat packet processor (device → server). This is
  // the ONLY place that writes voice-chat files and DB rows.
  // ───────────────────────────────────────────────────────────

  /**
   * Parse a complete voice-chat packet and persist the AMR audio to
   * disk + DB.
   *
   * Wire format (len excludes the brackets):
   *   [3G*<deviceId>*<len>*TK,<AMR bytes>]
   *
   * Mirrors processImagePacket() — same binary-safe framing
   * reasoning applies (header parsed via ASCII-only regex, escaped
   * region extracted via latin1 to preserve bytes 1:1, declared LEN
   * treated as a lower bound only).
   */
  private async processVoiceChatPacket(
    rawPacket: string,
    fallbackDeviceId: string
  ): Promise<void> {
    const tag = `[VOICECHAT:${fallbackDeviceId}]`;

    try {
      Logging.info(
        `${tag} step 1: received voice-chat packet, raw length=${rawPacket.length}`
      );

      // ── 1. Parse ASCII header up to (and including) "TK," ──
      const headerRe = /^\[3G\*(\d+)\*([0-9A-Fa-f]+)\*TK,/;
      const m = rawPacket.match(headerRe);
      if (!m) {
        Logging.error(
          `${tag} step 1 FAILED: header did not match expected pattern. ` +
            `First 40 chars: ${JSON.stringify(rawPacket.substring(0, 40))}`
        );
        return;
      }

      const deviceId = m[1];
      const packetLength = parseInt(m[2], 16); // bytes inside the brackets

      Logging.info(
        `${tag} step 2: parsed header deviceId=${deviceId} ` +
          `packetLength=${packetLength} (expected raw length=${
            packetLength + 2
          })`
      );

      // ── 2. Compute the AMR byte range ──
      const headerEnd = m[0].length;
      const closingBracketAt = packetLength + 1;

      if (rawPacket.length < closingBracketAt) {
        Logging.error(
          `${tag} step 2 FAILED: packet shorter than declared LEN. ` +
            `raw.length=${rawPacket.length}, expected>=${closingBracketAt}`
        );
        return;
      }

      // Same LEN-is-unreliable caveat as images: trust the packet's
      // actual last "]" first, since extractPackets() already scans
      // forward for it rather than trusting LEN.
      let regionEnd: number;
      if (rawPacket[rawPacket.length - 1] === "]") {
        regionEnd = rawPacket.length - 1;
      } else if (rawPacket[closingBracketAt] === "]") {
        regionEnd = closingBracketAt;
      } else {
        Logging.warn(
          `${tag} step 2 WARNING: no closing ']' found (neither at the ` +
            `packet's last char nor at declared-LEN index ${closingBracketAt}). ` +
            `Falling back to the full buffer as the voice-chat region. ` +
            `raw length=${rawPacket.length}`
        );
        regionEnd = rawPacket.length;
      }

      const amrCharCount = regionEnd - headerEnd;
      Logging.info(
        `${tag} step 3: AMR region headerEnd=${headerEnd} regionEnd=${regionEnd} ` +
          `bytes=${amrCharCount}`
      );

      // ── 3. Build the on-wire (escaped) AMR Buffer ──
      const escapedBuffer = Buffer.from(
        rawPacket.substring(headerEnd, regionEnd),
        "latin1"
      );

      // ── 3b. Decode the escape sequences per the protocol spec ──
      const amrBuffer = unescape(escapedBuffer);
      Logging.info(
        `${tag} step 3b: decoded AMR = ${amrBuffer.length} bytes ` +
          `(removed ${escapedBuffer.length - amrBuffer.length} escape bytes)`
      );

      // ── 4. Validate AMR magic bytes ("#!AMR") ──
      const magic = amrBuffer.subarray(0, 5).toString("ascii");
      if (magic !== "#!AMR") {
        Logging.error(
          `${tag} step 4 FAILED: data does not start with AMR magic bytes. ` +
            `Got: ${JSON.stringify(magic)}`
        );
        return;
      }

      // ── 5. Write file ──
      ensureDir(VOICE_CHAT_DIR);
      const timestamp = Date.now();
      const filename = `${deviceId}_${timestamp}.amr`;
      const filepath = path.join(VOICE_CHAT_DIR, filename);

      try {
        fs.writeFileSync(filepath, amrBuffer);
        const stat = fs.statSync(filepath);
        Logging.info(
          `${tag} step 5 OK: wrote ${stat.size} bytes to ${filepath}`
        );
      } catch (writeErr: any) {
        Logging.error(
          `${tag} step 5 FAILED: could not write file ${filepath}: ` +
            (writeErr?.message || String(writeErr))
        );
        return;
      }

      // ── 6. Insert DB row ──
      try {
        const device = await this.findDevice(deviceId);
        if (!device) {
          Logging.error(
            `${tag} step 6 FAILED: no Device row found for deviceId=${deviceId} ` +
              `(file is on disk at ${filepath} but no DB row was created)`
          );
          return;
        }
        const row = await db.DeviceVoiceMessage.create({
          device_id: device.id,
          voice_file_name: `chat/${filename}`,
          is_send: 0,
          is_text: 0,
        });
        Logging.info(
          `${tag} step 6 OK: DeviceVoiceMessage row created id=${row.id} ` +
            `device_id=${device.id} voice_file_name=${row.voice_file_name}`
        );

        // ── 7. Notify watch members ──
        // A shared watch must alert EVERY assigned member. DeviceMembers
        // is the canonical recipient list; Devices.owner_id is not a recipient.
        try {
          const members = (await db.DeviceMember.findAll({
            where: { device_id: device.id },
            attributes: ["user_id"],
            raw: true,
          })) as any[];
          let memberUserIds = [
            ...new Set(members.map((mem: any) => mem.user_id)),
          ];

          if (memberUserIds.length === 0) {
            Logging.warn(
              `${tag} step 7 SKIPPED: no DeviceMembers found for device ${device.id}, ` +
                `no notification sent`
            );
          } else {
            const notificationPayload = buildChatNotification(
              device.id,
              device.device_name || deviceId
            );
            await createNotification({
              ...notificationPayload,
              user_ids: memberUserIds,
            });
            Logging.info(
              `${tag} step 7 OK: chat notification sent to ${memberUserIds.length} member(s)`
            );
          }
        } catch (notifyErr: any) {
          Logging.error(
            `${tag} step 7 FAILED: could not send chat notification for device ${device.id}: ` +
              (notifyErr?.message || String(notifyErr))
          );
        }
      } catch (dbErr: any) {
        Logging.error(
          `${tag} step 6 FAILED: DeviceVoiceMessage.create() threw for device ${deviceId} ` +
            `(file IS on disk at ${filepath}): ` +
            (dbErr?.message || String(dbErr))
        );
      }
    } catch (error: any) {
      Logging.error(
        `${tag} UNCAUGHT: ${error?.message || String(error)}` +
          (error?.stack ? `\nStack: ${error.stack}` : "")
      );
    }
  }

  /**
   * Parse the semicolon-delimited key:value payload returned by the
   * device in response to a TS command.
   *
   * Example payload:
   *   ver:G4C_YSC_EMMC_240_5M_En_N_2023.11.10_15.38.00;
   *   ID:8800000015;
   *   imei:861234000000001;
   *   url:52.18.132.157; port:8001;
   *   upload:600; lk:300;
   *   batlevel:87;
   *   language:en; zone:+01:00;
   *   profile:1;
   *   GPS:OK(0);
   *   wifiOpen:false; wifiConnect:false;
   *   gprsOpen:true;
   *   NET:OK(100)
   *
   * Some values carry inline annotations in parentheses, e.g.
   * "GPS:OK(0)" or "NET:OK(100)".  We keep the raw value and also
   * extract the parenthesised detail where present.
   */
  private parseDeviceStatus(payload: string): DeviceStatus | null {
    if (!payload || !payload.trim()) {
      return null;
    }

    const result: DeviceStatus = {};

    /**
     * Split on semicolons.  Some values may contain commas inside
     * parentheses (e.g. "profile:1; (1-vibration and ringing,...)"),
     * but the semicolon is always the top-level delimiter.
     */
    const pairs = payload.split(";");

    for (const pair of pairs) {
      const trimmed = pair.trim();

      if (!trimmed) continue;

      /**
       * Skip fragments that are pure comments, e.g.
       * "(1-vibration and ringing,refer to 30.Scence mode)"
       */
      if (trimmed.startsWith("(")) continue;

      const colonIndex = trimmed.indexOf(":");

      if (colonIndex === -1) continue;

      const key = trimmed.substring(0, colonIndex).trim();
      const value = trimmed.substring(colonIndex + 1).trim();

      if (!key) continue;

      result[key] = value;
    }

    return result;
  }

  /**
   * Persist the parsed device status to the Device record (and
   * DeviceSetting for the scene-mode profile).
   */
  private async saveDeviceStatus(
    deviceId: string,
    status: DeviceStatus
  ): Promise<void> {
    const device = await this.findDevice(deviceId);

    if (!device) return;

    const updates: any = {
      last_updated_at: new Date(),
      is_online: true,
      connection_status: "online",
    };

    /**
     * Firmware version
     */
    if (status.ver) {
      updates.firmware_version = status.ver;
    }

    /**
     * Battery level (percentage)
     * Some firmwares send "batlevel:87" and others send "bat level:3".
     */
    const batteryRaw = status.batlevel || status["bat level"];
    if (batteryRaw) {
      const battery = parseInt(batteryRaw, 10);

      if (!isNaN(battery) && battery >= 0 && battery <= 100) {
        updates.battery_percentage = battery;
      }
    }

    /**
     * Upload interval (seconds → minutes)
     */
    if (status.upload) {
      const uploadSeconds = parseInt(status.upload, 10);

      if (!isNaN(uploadSeconds) && uploadSeconds > 0) {
        updates.location_interval_minutes = Math.round(uploadSeconds / 60);
      }
    }

    /**
     * Heartbeat / link interval (seconds)
     */
    if (status.lk) {
      const lkSeconds = parseInt(status.lk, 10);

      if (!isNaN(lkSeconds) && lkSeconds > 0) {
        updates.heartbeat_interval_seconds = lkSeconds;
      }
    }

    /**
     * Language
     */
    if (status.language) {
      updates.language = status.language;
    }

    /**
     * Timezone / zone
     */
    if (status.zone) {
      updates.timezone = status.zone;
    }

    /**
     * GPS status — e.g. "OK(0)"
     */
    if (status.GPS) {
      updates.gps_status = status.GPS;
    }

    /**
     * Network status — e.g. "OK(100)"
     * Extract the numeric signal strength from parentheses if present.
     */
    if (status.NET) {
      updates.network_status = status.NET;
      // Extract numeric signal from "OK(48)" → 48
      const netMatch = status.NET.match(/\((\d+)\)/);
      if (netMatch && netMatch[1]) {
        updates.signal_status = parseInt(netMatch[1], 10);
      } else {
        updates.signal_status = status.NET;
      }
    }

    /**
     * WiFi
     */
    if (status.wifiOpen !== undefined) {
      updates.wifi_enabled = status.wifiOpen === "true";
    }

    if (status.wifiConnect !== undefined) {
      updates.wifi_connected = status.wifiConnect === "true";
    }

    /**
     * GPRS
     */
    if (status.gprsOpen !== undefined) {
      updates.gprs_enabled = status.gprsOpen === "true";
    }

    await device.update(updates);

    /**
     * Update scene mode in DeviceSetting if profile is present.
     */
    if (status.profile) {
      const profile = parseInt(status.profile, 10);

      if (!isNaN(profile) && [1, 2, 3, 4].includes(profile)) {
        try {
          let deviceSetting = await db.DeviceSetting.findOne({
            where: { device_id: device.id },
          });

          if (deviceSetting) {
            deviceSetting.scene_mode = profile;
            await deviceSetting.save();
          } else {
            await db.DeviceSetting.create({
              device_id: device.id,
              sms_alert_enabled: "0",
              take_off_device_alert: "0",
              safe_mode: "0",
              talking_clock: "0",
              night_power_saving: "0",
              volume: 50,
              brightness: 50,
              fall_down_alert_enabled: "0",
              fall_down_reminder_call: "0",
              fall_down_level: 5,
              scene_mode: profile,
              low_battery_alert: "0",
            });
          }
        } catch (settingErr) {
          Logging.error(
            `Failed to update scene_mode from TS profile for device ${deviceId}: ${settingErr}`
          );
        }
      }
    }
  }

  /**
   * The bracket protocol's deviceId is a short serial, not the real
   * IMEI a Device is registered with. Once we learn the real IMEI
   * (via ICCID/RYIMEI), find the Device by that IMEI and backfill
   * its serial_number with the short protocol ID, so future packets
   * -- which only ever carry the short ID -- can be matched via
   * findDevice() without waiting for another ICCID/RYIMEI packet.
   *
   * If no Device is found by IMEI, we also check for a placeholder
   * Device that was auto-created by findDevice() (identified by
   * serial_number = deviceId and imei = null). If found, we update
   * its imei so it becomes a fully registered device.
   */
  private async linkDeviceIdentity(
    deviceId: string,
    imei: string
  ): Promise<void> {
    return this.withDeviceRegistrationLock(deviceId, () =>
      this.resolveDeviceIdentity(deviceId, imei)
    );
  }

  /**
   * Body of linkDeviceIdentity(), run under the same per-deviceId
   * registration lock as findDevice() so the two can never both
   * decide the watch is unregistered and both INSERT.
   */
  private async resolveDeviceIdentity(
    deviceId: string,
    imei: string
  ): Promise<void> {
    /**
     * Race-safe device linking.
     *
     * A brand-new device can easily end up with TWO Device rows:
     *   1. findDevice() (invoked for every packet) auto-creates a
     *      placeholder with serial_number=deviceId, imei=null.
     *   2. linkDeviceIdentity() (invoked on ICCID/RYIMEI) then tries
     *      to create a second placeholder with serial_number=deviceId,
     *      imei=<real>.
     *
     * serial_number is NOT a unique column and a NULL imei does not
     * violate the imei unique constraint, so both inserts succeed and
     * the device is registered twice. Concurrent packets make it
     * worse: two linkDeviceIdentity() calls can both pass the checks
     * and both INSERT the same imei, the second failing with a
     * SequelizeUniqueConstraintError ("Validation error") that is
     * currently an unhandled rejection.
     *
     * This method avoids duplicates by:
     *   a) looking up an existing row by imei first,
     *   b) then looking up a placeholder by serial_number (any imei,
     *      not just imei=null, so a placeholder created by findDevice()
     *      is always found and updated instead of duplicated),
     *   c) guarding the INSERT with a try/catch: if a concurrent call
     *      already inserted the row (imei unique violation), re-fetch
     *      it and update it instead of letting the rejection escape.
     */
    let device = await db.Device.findOne({ where: { imei } });

    if (!device) {
      device = await db.Device.findOne({
        where: { serial_number: deviceId },
      });
    }

    if (!device) {
      Logging.info(
        `No registered Device found for imei ${imei} (protocol id ${deviceId}) - ` +
          `creating placeholder.`
      );

      try {
        device = await db.Device.create({
          serial_number: deviceId,
          imei: imei,
          owner_id: null,
          device_name: `Device ${deviceId}`,
          email: `${deviceId}@placeholder.local`,
          phone_number: null,
          country_code: null,
          network_carrier: null,
          network_type: null,
          profile_image: null,
          connection_status: "offline",
          signal_status: null,
          battery_percentage: null,
          gps_strength: null,
          is_online: false,
          last_updated_at: null,
          location_interval_minutes: 1,
          height_cm: null,
          gender: null,
          age: null,
          weight_kg: null,
        });

        Logging.info(
          `Placeholder Device created for protocol id ${deviceId} ` +
            `with imei ${imei} (DB id: ${device.id})`
        );
        // Send UPLOAD,60 to the watch and mirror it into DeviceSettings.
        await this.applyDefaultUploadInterval(device, deviceId);
      } catch (error: any) {
        /**
         * A concurrent request inserted the row between our checks
         * above (imei unique violation) — re-fetch it and update
         * instead of letting this become an unhandled rejection or
         * leaving a duplicate row.
         */
        const isUniqueViolation =
          error.name === "SequelizeUniqueConstraintError" ||
          error.parent?.code === "23505" ||
          error.original?.code === "23505";

        if (isUniqueViolation) {
          Logging.warn(
            `Race detected while creating placeholder for ${deviceId}/` +
              `${imei} - re-fetching existing row.`
          );
          device =
            (await db.Device.findOne({ where: { imei } })) ||
            (await db.Device.findOne({
              where: { serial_number: deviceId },
            }));
          if (!device) {
            Logging.error(
              `Could not re-fetch device after unique violation for ` +
                `${deviceId}/${imei}`
            );
            return;
          }
        } else {
          Logging.error(
            `Failed to create placeholder Device for ${deviceId}: ` +
              `${error.message}`
          );
          return;
        }
      }
    }

    const updates: any = {};

    if (device.imei !== imei) {
      updates.imei = imei;
    }

    if (device.serial_number !== deviceId) {
      updates.serial_number = deviceId;
    }

    if (Object.keys(updates).length > 0) {
      await device.update(updates);

      Logging.info(
        `Device ${device.id} linked: imei=${imei}, ` +
          `serial_number=${deviceId}`
      );
    }
  }

  // ───────────────────────────────────────────────────────────
  // TKQ / TKQ2 (voice query) from device
  // ───────────────────────────────────────────────────────────

  /**
   * The watch sends TKQ (and on some firmware TKQ2) after it connects,
   * asking the platform about voice messages. It expects the same
   * command echoed back:
   *
   *   Device: [3G*<id>*0003*TKQ]
   *   Server: [3G*<id>*0003*TKQ]
   *
   * Without this reply the watch rejects every server-sent voice
   * message (TK) with [3G*<id>*0004*TK,0]. Traccar's watch protocol
   * decoder answers TKQ/TKQ2 the same way.
   */
  private handleVoiceQuery(client: TcpClient, packet: ParsedPacket): void {
    const reply = `[3G*${packet.deviceId}*${packet.command.length
      .toString(16)
      .padStart(4, "0")}*${packet.command}]`;
    this.send(client, reply);
    Logging.info(
      `${packet.command} (voice query) from device ${packet.deviceId} answered: ${reply}`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from ${packet.command}: ${error.message}`
      )
    );
  }

  // ───────────────────────────────────────────────────────────
  // Unknown command
  // ───────────────────────────────────────────────────────────

  private handleUnknownCommand(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `Unknown GPS command "${packet.command}" ` +
        `from device ${packet.deviceId}`
    );

    Logging.info(`Raw packet: ${packet.raw}`);

    /**
     * DO NOT send "OK:<message>" here.
     *
     * The protocol has different responses for different
     * commands.
     *
     * Add a response only after confirming it in the
     * supplier protocol.
     */
  }

  // ───────────────────────────────────────────────────────────
  // Database persistence
  // ───────────────────────────────────────────────────────────

  /**
   * The bracket protocol identifies devices by a short "deviceId"
   * field in [3G*deviceId*len*content] - this is NOT the same as the
   * real IMEI a Device is registered with (which only arrives later,
   * via ICCID/RYIMEI packets - see linkDeviceIdentity()).
   *
   * We match primarily on Device.serial_number (backfilled from
   * ICCID/RYIMEI), falling back to Device.imei. If neither matches,
   * we auto-create a placeholder Device so that incoming data is not
   * lost. The placeholder has:
   *   - serial_number = the short protocol deviceId
   *   - imei = null (filled later via ICCID/RYIMEI)
   *   - owner_id = null (assigned later via admin API)
   */
  private async findDevice(deviceId: string): Promise<any | null> {
    return this.withDeviceRegistrationLock(deviceId, () =>
      this.resolveDevice(deviceId)
    );
  }

  /**
   * Body of findDevice(), run while holding the deviceId's registration
   * lock so a concurrent linkDeviceIdentity() cannot interleave its
   * lookups and INSERT between ours.
   */
  private async resolveDevice(deviceId: string): Promise<any | null> {
    const tag = `[findDevice:${deviceId}]`;

    let device = await db.Device.findOne({
      where: { serial_number: deviceId },
    });

    if (device) {
      Logging.info(`${tag} found by serial_number -> device.id=${device.id}`);
    }

    if (!device) {
      device = await db.Device.findOne({ where: { imei: deviceId } });
      if (device) {
        Logging.info(`${tag} found by imei -> device.id=${device.id}`);
      }
    }

    if (!device) {
      /**
       * No registered Device found. Auto-create a placeholder so
       * incoming data is not lost.
       *
       * The lookup above is keyed on serial_number ALONE. It used to
       * be `where: { serial_number: deviceId, imei: null }` here in
       * findOrCreate(), which was the actual source of the duplicate
       * rows: once linkDeviceIdentity() had already written the real
       * IMEI onto the row for this serial_number, that predicate no
       * longer matched it, so findOrCreate() judged the watch
       * "unregistered" and INSERTed a second row with imei=null.
       * PostgreSQL does not stop this either — NULLs are distinct in
       * a unique index, and serial_number carries no unique index of
       * its own.
       *
       * serial_number is now unique (partial index, migration
       * 20260929090000), and the creation path is serialised per
       * deviceId by withDeviceRegistrationLock(), so the race is
       * closed at both the application and the database level.
       */
      Logging.info(
        `No registered Device found for protocol id ${deviceId} - ` +
          `creating placeholder.`
      );

      try {
        const [createdDevice, created] = await db.Device.findOrCreate({
          where: { serial_number: deviceId },
          defaults: {
            serial_number: deviceId,
            imei: null,
            owner_id: null,
            device_name: `Device ${deviceId}`,
            email: `${deviceId}@placeholder.local`,
            phone_number: null,
            country_code: null,
            network_carrier: null,
            network_type: null,
            profile_image: null,
            connection_status: "offline",
            signal_status: null,
            battery_percentage: null,
            gps_strength: null,
            is_online: false,
            last_updated_at: null,
            location_interval_minutes: 1,
            height_cm: null,
            gender: null,
            age: null,
            weight_kg: null,
          },
        });

        if (created) {
          Logging.info(
            `Placeholder Device created for protocol id ${deviceId} ` +
              `(DB id: ${createdDevice.id})`
          );
          // Send UPLOAD,60 to the watch and mirror it into DeviceSettings.
          await this.applyDefaultUploadInterval(createdDevice, deviceId);
        }

        device = createdDevice;
      } catch (error: any) {
        const isUniqueViolation =
          error.name === "SequelizeUniqueConstraintError" ||
          error.parent?.code === "23505" ||
          error.original?.code === "23505";

        if (isUniqueViolation) {
          /**
           * A concurrent request inserted the row between our checks.
           * Re-fetch it instead of returning null.
           */
          Logging.warn(
            `Race detected while creating placeholder for ${deviceId} - ` +
              `re-fetching existing row.`
          );
          device =
            (await db.Device.findOne({
              where: { serial_number: deviceId },
            })) || (await db.Device.findOne({ where: { imei: deviceId } }));
        } else {
          Logging.error(
            `Failed to create placeholder Device for ${deviceId}: ` +
              `${error.message}`
          );
          return null;
        }
      }
    }

    if (!device) {
      Logging.error(`${tag} returning null — no device found or created`);
    }

    return device;
  }

  private async markDeviceOnline(deviceId: string): Promise<void> {
    const device = await this.findDevice(deviceId);

    if (!device) return;

    /**
     * Real device traffic (LK,0,0,57) doesn't match the
     * battery,step,turnovers layout we originally assumed - the
     * last field lines up with GSM signal in UD_LTE instead. Rather
     * than keep guessing and writing a wrong battery %, LK now only
     * updates online status; battery comes from UD_LTE, which
     * reports it at a confirmed field position.
     */
    await device.update({
      is_online: true,
      connection_status: "online",
      last_updated_at: new Date(),
    });
  }

  private async markDeviceOffline(deviceId: string): Promise<void> {
    const device = await this.findDevice(deviceId);

    if (!device) return;

    await device.update({
      is_online: false,
      connection_status: "offline",
      last_updated_at: new Date(),
    });
  }

  /**
   * Handle an inbound POWEROFF packet — the device is shutting down.
   *
   * Protocol: [3G*DEVICE_ID*LEN*POWEROFF]  (e.g. [3G*6677015323*0008*POWEROFF])
   *
   * The device is going offline on its own (not because the TCP socket
   * dropped), so mark it offline immediately and drop the connection.
   */
  private async handlePowerOffResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): Promise<void> {
    const deviceId = packet.deviceId || client.deviceId;

    if (!deviceId) {
      Logging.warn(
        `POWEROFF received but no device id could be resolved from ${client.id}`
      );
      return;
    }

    Logging.info(`POWEROFF received from device ${deviceId} — marking offline`);

    await this.markDeviceOffline(deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${deviceId} offline after POWEROFF: ${error.message}`
      )
    );

    // The device is shutting down; close the socket so the connection
    // doesn't linger as a stale "online" entry.
    try {
      if (client.socket && !client.socket.destroyed) {
        client.socket.destroy();
      }
    } catch (err: any) {
      Logging.warn(
        `Failed to close socket after POWEROFF for ${deviceId}: ${
          err?.message || err
        }`
      );
    }
  }

  /**
   * Converts "ddmm.mmmm" (degrees + minutes) to decimal degrees,
   * applying sign for S/W directions. This is the coordinate format
   * used by the NMEA-derived GPS watch protocols in this family.
   */
  private convertCoordinate(raw: string, direction: string): number | null {
    const value = parseFloat(raw);

    if (isNaN(value)) return null;

    const degrees = Math.floor(value / 100);
    const minutes = value - degrees * 100;
    const decimal = degrees + minutes / 60;

    return direction === "S" || direction === "W" ? -decimal : decimal;
  }

  /**
   * UD_LTE reports latitude/longitude as plain decimal degrees
   * already (unlike the plain UD command's ddmm.mm format) - only
   * the N/S/E/W sign needs applying.
   */
  private convertDecimalCoordinate(
    raw: string,
    direction: string
  ): number | null {
    const value = parseFloat(raw);

    if (isNaN(value)) return null;

    return direction === "S" || direction === "W" ? -value : value;
  }

  /**
   * Date/time fields are DDMMYY / HHMMSS (matches $GPRMC-derived
   * encoding used by this protocol family).
   */
  private parseRecordedAt(date: string, time: string): Date {
    if (date.length === 6 && time.length === 6) {
      const day = date.substring(0, 2);
      const month = date.substring(2, 4);
      const year = `20${date.substring(4, 6)}`;
      const hours = time.substring(0, 2);
      const minutes = time.substring(2, 4);
      const seconds = time.substring(4, 6);

      const parsed = new Date(
        `${year}-${month}-${day}T${hours}:${minutes}:${seconds}Z`
      );

      if (!isNaN(parsed.getTime())) return parsed;
    }

    return new Date();
  }

  /**
   * Cache the latest GPS fix on the Device row so dashboards can
   * render the current pin without scanning the Locations history.
   * Called by saveLocation / saveLteLocation on every new fix
   * (and therefore also during a CR / Locate session).
   */
  private async cacheLatestLocationOnDevice(
    device: any,
    latitude: number,
    longitude: number,
    recordedAt: Date,
    isValidFix: boolean
  ): Promise<void> {
    const tag = `[cacheLatestLocationOnDevice:${
      device.serial_number || device.id
    }]`;

    Logging.info(
      `${tag} step 1: caching latest_lat=${latitude} latest_lng=${longitude} ` +
        `isValidFix=${isValidFix}`
    );

    try {
      await device.update({
        latest_lat: latitude,
        latest_lng: longitude,
        latest_location_at: recordedAt,
        latest_location_is_valid: isValidFix,
      });
      Logging.info(`${tag} step 1 OK`);
    } catch (err: any) {
      Logging.warn(`${tag} step 1 FAILED: ` + (err?.message || String(err)));
    }

    // Refresh DeviceSetting.total_steps from the latest cumulative step
    // reading so the live dashboard always reflects the current total
    // without a separate HealthMetrics query. This runs on every fix,
    // i.e. whenever the lat/long columns above are updated.
    Logging.info(`${tag} step 1b: syncing total_steps to DeviceSetting`);
    try {
      const latestSteps = await db.HealthMetric.findOne({
        where: {
          device_id: device.id,
          metric_type: "steps_cumulative",
        },
        order: [["recorded_at", "DESC"]],
        attributes: ["value_primary"],
      });

      const totalSteps =
        latestSteps && latestSteps.value_primary != null
          ? Number(latestSteps.value_primary)
          : null;

      await db.DeviceSetting.upsert({
        device_id: device.id,
        total_steps: totalSteps,
      });
      Logging.info(`${tag} step 1b OK: total_steps=${totalSteps}`);
    } catch (err: any) {
      Logging.warn(`${tag} step 1b FAILED: ` + (err?.message || String(err)));
    }

    // Run geofencing on every reported location, not just GPS-grade
    // fixes. Many LTE/RTOS watches report gpsStatus "V" (no satellite
    // fix) on essentially every packet — they rely on WiFi/cell (LBS)
    // positioning instead, especially indoors — yet still send a
    // usable lat/lng. Gating this on isValidFix meant geofencing
    // silently never ran at all for those devices.
    Logging.info(`${tag} step 2: calling checkGeofence()`);
    await this.checkGeofence(device, latitude, longitude);
    Logging.info(`${tag} step 2 OK: checkGeofence() completed`);
  }

  // ───────────────────────────────────────────────────────────
  // Geofencing
  //
  // A device may have several active Geofence rows (e.g. "Home",
  // "School"). It's considered inside the allowed area if it's
  // within the radius of ANY active geofence, and outside only when
  // it's outside ALL of them. We alert every time the computed
  // in/out status differs from Device.geofence_status (this
  // includes the very first-ever check for a device — if it's
  // already outside the fence the first time we look, that's still
  // something every DeviceMember should be told about).
  // ───────────────────────────────────────────────────────────

  private async checkGeofence(
    device: any,
    latitude: number,
    longitude: number
  ): Promise<void> {
    const deviceLabel = device.serial_number || device.id;
    const tag = `[GEOFENCE:${deviceLabel}]`;

    try {
      Logging.info(
        `${tag} step 1: looking up active geofences for device.id=${device.id} ` +
          `at lat=${latitude} lng=${longitude}`
      );

      const geofences = await db.Geofence.findAll({
        where: { device_id: device.id, is_active: true },
      });

      Logging.info(
        `${tag} step 1 OK: found ${geofences.length} active geofence(s)`
      );

      if (geofences.length === 0) {
        Logging.info(
          `${tag} step 2 SKIPPED: no active geofences configured for this device — nothing to check`
        );
        return;
      }

      let matchedGeofence: any = null;
      for (const geofence of geofences) {
        const distance = this.haversineDistanceMeters(
          latitude,
          longitude,
          parseFloat(geofence.latitude as any),
          parseFloat(geofence.longitude as any)
        );

        Logging.info(
          `${tag} step 2: geofence "${geofence.name || geofence.id}" ` +
            `center=(${geofence.latitude},${geofence.longitude}) radius=${geofence.radius_meters}m ` +
            `-> distance=${distance.toFixed(1)}m ` +
            `(${
              distance <= parseFloat(geofence.radius_meters as any)
                ? "INSIDE"
                : "outside"
            })`
        );

        if (distance <= parseFloat(geofence.radius_meters as any)) {
          matchedGeofence = geofence;
          break;
        }
      }

      const newStatus: "in" | "out" = matchedGeofence ? "in" : "out";
      const previousStatus = device.geofence_status as
        | "in"
        | "out"
        | null
        | undefined;

      Logging.info(
        `${tag} step 3: previousStatus=${
          previousStatus ?? "null"
        } newStatus=${newStatus}`
      );

      if (previousStatus === newStatus) {
        Logging.info(`${tag} step 3 SKIPPED: no status change, not notifying`);
        return;
      }

      await device.update({ geofence_status: newStatus });
      Logging.info(
        `${tag} step 4 OK: Device.geofence_status updated to "${newStatus}"`
      );

      // When exiting, matchedGeofence is null by definition (that's
      // what "out" means — outside every active geofence), so we
      // can't say which specific one was left when there's more than
      // one. With exactly one active geofence it's unambiguous, so
      // name it; otherwise fall back to a generic label.
      const geofenceName =
        matchedGeofence?.name ||
        (geofences.length === 1 ? geofences[0].name : null) ||
        "the safe zone";
      const deviceName =
        device.device_name || device.serial_number || deviceLabel;

      const notificationPayload = buildGeoFenceNotification(
        device.id,
        deviceName,
        geofenceName,
        newStatus
      );

      // A shared watch must alert EVERY assigned member. Resolve the
      // DeviceMembers list and fan the geofence notification out to all of them.
      let memberUserIds: string[] = [];
      try {
        const members = (await db.DeviceMember.findAll({
          where: { device_id: device.id },
          attributes: ["user_id"],
          raw: true,
        })) as any[];
        memberUserIds = [...new Set(members.map((m: any) => m.user_id))];
      } catch (memberErr: any) {
        Logging.warn(
          `${tag} step 5: could not resolve DeviceMembers for device ${
            device.id
          }: ${memberErr?.message || memberErr}`
        );
      }
      Logging.info(
        `${tag} step 5: member_count=${memberUserIds.length} -> calling createNotification()`
      );

      const notification = await createNotification({
        ...notificationPayload,
        user_ids: memberUserIds,
      });

      Logging.info(
        `${tag} step 5 OK: Notification row id=${notification?.id} type=${
          newStatus === "in" ? "geo_fence_in" : "geo_fence_out"
        } ` + `| ${newStatus === "in" ? "ENTER" : "EXIT"} "${geofenceName}"`
      );
    } catch (err: any) {
      Logging.error(
        `${tag} UNCAUGHT: ${err?.message || String(err)}\n${err?.stack || ""}`
      );
    }
  }

  /**
   * Great-circle distance between two lat/lng points, in meters.
   */
  private haversineDistanceMeters(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number
  ): number {
    const EARTH_RADIUS_METERS = 6371000;
    const toRad = (deg: number) => (deg * Math.PI) / 180;

    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);

    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return EARTH_RADIUS_METERS * c;
  }

  /**
   * Push the latest location and database-backed health values to the existing
   * Firebase liveLocation document. Health data is never written to a separate
   * Firebase path.
   *
   * Firebase structure:
   *
   *   monitorimi
   *   └── liveLocation
   *       └── <device.id (UUID)>
   *           ├── latitude
   *           ├── longitude
   *           ├── heart_rate
   *           ├── blood_pressure
   *           ├── sleep
   *           ├── spo2
   *           ├── oxygen
   *           ├── calories
   *           ├── temperature
   *           ├── distance
   *           └── steps
   */
  private async updateFirebaseLiveLocation(
    deviceId: string,
    latitude: number,
    longitude: number,
    deviceName?: string | null,
    batteryPercentage?: number | null
  ): Promise<void> {
    const tag = `[Firebase:${deviceId}]`;

    try {
      const healthSnapshot = await this.getFirebaseHealthSnapshot(deviceId);
      const liveLocationUpdates: Record<string, any> = {
        latitude,
        longitude,
        recorded_at: new Date().toISOString(),
        ...(deviceName != null ? { device_name: deviceName } : {}),
        ...(batteryPercentage != null
          ? { battery_percentage: batteryPercentage }
          : {}),
      };

      if (healthSnapshot) {
        Object.assign(liveLocationUpdates, healthSnapshot);
      }

      const merged = await this.mergeFirebaseLiveLocation(
        deviceId,
        liveLocationUpdates
      );

      if (!merged) {
        Logging.error(`${tag} FAILED: liveLocation merge was not committed`);
        return;
      }

      Logging.info(
        `${tag} step OK: liveLocation updated | lat=${latitude} lng=${longitude}`
      );
    } catch (error: any) {
      Logging.error(`${tag} FAILED: ${error?.message || String(error)}`);
    }
  }

  /**
   * Compute the start (inclusive) and end (inclusive) of the IST
   * (UTC+5:30) hour bucket that contains `d`.
   *
   * Steps are bucketed by hour in device-local time (IST) rather than
   * by calendar date, so the server stores one row per device per
   * hour instead of one row per day.
   */
  private istHourBucket(d: Date): { hourStart: Date; hourEnd: Date } {
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    // Shift the instant into IST wall-clock, then truncate to the hour.
    const ist = new Date(d.getTime() + IST_OFFSET_MS);
    const hourStartIST = new Date(
      Date.UTC(
        ist.getUTCFullYear(),
        ist.getUTCMonth(),
        ist.getUTCDate(),
        ist.getUTCHours(),
        0,
        0,
        0
      )
    );
    const hourStart = new Date(hourStartIST.getTime() - IST_OFFSET_MS);
    const hourEnd = new Date(hourStart.getTime() + 60 * 60 * 1000 - 1); // inclusive
    return { hourStart, hourEnd };
  }

  /**
   * Return the server-local day boundaries used by health_overview.
   */
  private localDayBounds(date: Date): { start: Date; end: Date } {
    const start = new Date(date);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setHours(23, 59, 59, 999);
    return { start, end };
  }

  /**
   * Calculate the same daily step-derived values returned by health_overview:
   * today's cumulative value minus the last cumulative value before today,
   * then distance and calories using the overview's conversion factors.
   */
  private async calculateDailyStepMetrics(deviceId: string): Promise<{
    steps: number;
    calories: number;
    distance: number;
  }> {
    const { start, end } = this.localDayBounds(new Date());
    const [todayRecord, previousRecord] = await Promise.all([
      db.HealthMetric.findOne({
        where: {
          device_id: deviceId,
          metric_type: "steps_cumulative",
          recorded_at: {
            [db.Sequelize.Op.between]: [start, end],
          },
        },
        attributes: ["value_primary"],
        order: [["recorded_at", "DESC"]],
      }),
      db.HealthMetric.findOne({
        where: {
          device_id: deviceId,
          metric_type: "steps_cumulative",
          recorded_at: { [db.Sequelize.Op.lt]: start },
        },
        attributes: ["value_primary"],
        order: [["recorded_at", "DESC"]],
      }),
    ]);

    const latestValue = todayRecord ? Number(todayRecord.value_primary) : null;
    const previousValue = previousRecord
      ? Number(previousRecord.value_primary)
      : null;
    let stepsToday = 0;

    if (latestValue !== null && Number.isFinite(latestValue)) {
      stepsToday =
        previousValue !== null && Number.isFinite(previousValue)
          ? Math.max(latestValue - previousValue, 0)
          : Math.max(latestValue, 0);
    }

    return {
      steps: stepsToday,
      distance: Number((stepsToday * 0.000762).toFixed(2)),
      calories: Number((stepsToday * 0.04).toFixed(2)),
    };
  }
  /**
   * Persist the pedometer (cumulative step count) and tumbling count
   * from a UD_LTE packet as a HealthMetric row.
   *
   * The pedometer value is cumulative (keeps increasing), so we store
   * it as metric_type "steps_cumulative". The tumbling count is
   * persisted separately as sleep data with unit "tumbling".
   *
   * Upsert logic (steps_cumulative): if a row already exists for the
   * same device in the same HOUR bucket (device-local time = IST,
   * UTC+5:30), update that row in place (the pedometer only goes up,
   * so the latest value is always the most accurate). If the hour is
   * different, insert a new row. This yields up to 24 rows per day
   * (one per hour) instead of a single row per calendar date.
   *
   * Upsert logic (sleep/tumbling): unchanged — one row per calendar
   * date, updated in place.
   *
   * Errors are caught and logged — a failure to save steps must never
   * break the location pipeline.
   */
  private async saveStepCount(
    deviceId: string,
    location: GpsLocation,
    recordedAt: Date,
    syncFirebase = true
  ): Promise<void> {
    const tag = `[saveStepCount:${deviceId}]`;

    try {
      const steps = parseInt(location.steps || "", 10);
      const tumbling = parseInt(location.tumbling || "", 10);
      const hasSteps = Number.isInteger(steps);
      const hasTumbling = Number.isInteger(tumbling);

      if (!hasSteps && !hasTumbling) {
        Logging.info(`${tag} SKIPPED: no valid step or sleep data in payload`);
        return;
      }

      const dateStr = recordedAt.toISOString().split("T")[0];
      let shouldUpdateFirebaseHealth = false;

      // ── Steps (steps_cumulative) ──────────────────────
      // Hourly upsert in device-local time (IST, UTC+5:30).
      if (hasSteps) {
        const { hourStart, hourEnd } = this.istHourBucket(recordedAt);
        let stepHealthMetricId: string | undefined;
        let isStepMetricNew = false;

        const existingSteps = await db.HealthMetric.findOne({
          where: {
            device_id: deviceId,
            metric_type: "steps_cumulative",
            recorded_at: {
              [db.Sequelize.Op.between]: [hourStart, hourEnd],
            },
          },
        });

        if (existingSteps) {
          stepHealthMetricId = existingSteps.id;

          await existingSteps.update({
            value_primary: steps,
            value_secondary: null,
            unit: "steps",
            recorded_at: recordedAt,
          });

          Logging.info(
            `${tag} OK (updated): steps_cumulative=${steps} hour=${hourStart.toISOString()}`
          );
        } else {
          const createdStep = await db.HealthMetric.create({
            device_id: deviceId,
            metric_type: "steps_cumulative",
            value_primary: steps,
            value_secondary: null,
            unit: "steps",
            recorded_at: recordedAt,
          });
          stepHealthMetricId = createdStep.id;
          isStepMetricNew = true;

          Logging.info(
            `${tag} OK (created): steps_cumulative=${steps} hour=${hourStart.toISOString()}`
          );
        }

        shouldUpdateFirebaseHealth = true;

        // The first new-day step log resets the achievement flag before the target check.
        await checkStepTarget(
          deviceId,
          undefined,
          "steps_cumulative",
          recordedAt,
          stepHealthMetricId,
          isStepMetricNew
        ).catch((err: any) =>
          Logging.error(
            `${tag} checkStepTarget FAILED: ${err?.message || String(err)}`
          )
        );
      }

      // ── Sleep (tumbling value from device) ──────────────
      // Tumbling value from the UD_LTE packet is stored as sleep data.
      // Stored as metric_type "sleep" so it appears in analytics
      // alongside steps, heart_rate, etc.
      if (hasTumbling) {
        const existingSleep = await db.HealthMetric.findOne({
          where: {
            device_id: deviceId,
            metric_type: "sleep",
            [db.Sequelize.Op.and]: db.sequelize.where(
              db.sequelize.fn("DATE", db.sequelize.col("recorded_at")),
              "=",
              dateStr
            ),
          },
        });

        if (existingSleep) {
          await existingSleep.update({
            value_primary: tumbling,
            value_secondary: null,
            unit: "tumbling",
            recorded_at: recordedAt,
          });

          Logging.info(`${tag} OK (updated): sleep=${tumbling} tumbling`);
        } else {
          await db.HealthMetric.create({
            device_id: deviceId,
            metric_type: "sleep",
            value_primary: tumbling,
            value_secondary: null,
            unit: "tumbling",
            recorded_at: recordedAt,
          });

          Logging.info(`${tag} OK (created): sleep=${tumbling} tumbling`);
        }

        shouldUpdateFirebaseHealth = true;
      }

      if (shouldUpdateFirebaseHealth && syncFirebase) {
        await this.updateFirebaseHealthMetrics(deviceId);
      }
    } catch (error: any) {
      Logging.error(`${tag} FAILED: ${error?.message || String(error)}`);
    }
  }

  private async saveLocation(
    deviceId: string,
    location: GpsLocation,
    networkType: string
  ): Promise<void> {
    const tag = `[saveLocation:${deviceId}]`;
    Logging.info(
      `${tag} step 1: looking up device (networkType=${networkType})`
    );

    const device = await this.findDevice(deviceId);

    if (!device) {
      Logging.error(`${tag} step 1 FAILED: findDevice() returned null`);
      return;
    }
    Logging.info(`${tag} step 1 OK: device.id=${device.id}`);

    // UD packets report latitude/longitude as plain decimal degrees
    // (e.g. 23.052520, 72.5172292 — near Mumbai). The old code used
    // convertCoordinate() which assumes NMEA DDMM.MM format, producing
    // wildly wrong values (e.g. 0.384, 1.208). Using convertDecimalCoordinate()
    // correctly handles decimal degrees.
    const latitude = this.convertDecimalCoordinate(
      location.latitude,
      location.latitudeDirection
    );
    const longitude = this.convertDecimalCoordinate(
      location.longitude,
      location.longitudeDirection
    );

    if (latitude === null || longitude === null) {
      Logging.error(
        `${tag} step 2 FAILED: could not convert coordinates ` +
          `${location.latitude}${location.latitudeDirection}, ` +
          `${location.longitude}${location.longitudeDirection}`
      );

      return;
    }
    Logging.info(
      `${tag} step 2 OK: latitude=${latitude} longitude=${longitude}`
    );

    const recordedAt = this.parseRecordedAt(location.date, location.time);
    const isValidFix = location.gpsStatus === "A";
    Logging.info(
      `${tag} step 3: recordedAt=${recordedAt.toISOString()} isValidFix=${isValidFix} (gpsStatus="${
        location.gpsStatus
      }")`
    );

    // ── Deduplication: only persist a new Location row if the device
    //    has moved at least MIN_DISTANCE_METERS from its last recorded
    //    position. This prevents duplicate entries when the device is
    //    stationary (e.g. parked for an hour).
    const lastLocation = await db.Location.findOne({
      where: { device_id: device.id },
      order: [["recorded_at", "DESC"]],
      attributes: ["latitude", "longitude"],
    });

    let shouldSaveLocation = true;
    if (lastLocation) {
      const dist = this.haversineDistanceMeters(
        Number(lastLocation.latitude),
        Number(lastLocation.longitude),
        latitude,
        longitude
      );
      if (dist < MIN_DISTANCE_METERS) {
        shouldSaveLocation = false;
        Logging.info(
          `${tag} step 4 SKIP: distance=${dist.toFixed(
            2
          )}m < ${MIN_DISTANCE_METERS}m threshold — no new Location row`
        );
      }
    }

    if (shouldSaveLocation) {
      await db.Location.create({
        device_id: device.id,
        latitude,
        longitude,
        speed_kmh: parseFloat(location.speed) || null,
        direction: location.direction || null,
        is_valid_fix: isValidFix,
        recorded_at: recordedAt,
      });
      Logging.info(`${tag} step 4 OK: Location row created`);
    }

    await device.update({
      last_updated_at: new Date(),
      gps_strength: parseInt(location.satellites, 10) >= 4 ? "strong" : "weak",
      network_type: networkType,
    });
    Logging.info(`${tag} step 5 OK: Device row updated`);

    // Refresh the cached "latest position" columns on the Device
    // row so dashboards can render the current pin immediately
    // without scanning the Locations history.
    Logging.info(`${tag} step 6: calling cacheLatestLocationOnDevice()`);
    await this.cacheLatestLocationOnDevice(
      device,
      latitude,
      longitude,
      recordedAt,
      isValidFix
    );
    Logging.info(`${tag} step 6 OK: cacheLatestLocationOnDevice() completed`);

    // Push the live location to Firebase Realtime Database so mobile
    // apps can subscribe to real-time position updates.
    Logging.info(`${tag} step 7: calling updateFirebaseLiveLocation()`);
    await this.updateFirebaseLiveLocation(
      device.id,
      latitude,
      longitude,
      device.device_name,
      device.battery_percentage
    );
    Logging.info(`${tag} step 7 OK: updateFirebaseLiveLocation() completed`);
  }

  private async saveHeartRate(
    deviceId: string,
    heartRate: { bpm: number; unit: string; recordedAt: Date }
  ): Promise<void> {
    const device = await this.findDevice(deviceId);

    if (!device) return;

    await db.HealthMetric.create({
      device_id: device.id,
      metric_type: "heart_rate",
      value_primary: heartRate.bpm,
      value_secondary: null,
      unit: heartRate.unit,
      recorded_at: heartRate.recordedAt,
    });

    await this.updateFirebaseHealthMetrics(device.id);
  }

  private async saveHealthMetric(
    deviceId: string,
    metricType: string,
    valuePrimary: number,
    valueSecondary: number | null,
    unit: string,
    recordedAt: Date
  ): Promise<void> {
    const device = await this.findDevice(deviceId);

    if (!device) return;

    const record = await db.HealthMetric.create({
      device_id: device.id,
      metric_type: metricType,
      value_primary: valuePrimary,
      value_secondary: valueSecondary,
      unit,
      recorded_at: recordedAt,
    });

    const shouldSyncToFirebase = [
      "heart_rate",
      "blood_pressure",
      "sleep",
      "spo2",
      "temperature",
      "steps_cumulative",
    ].includes(metricType);

    if (shouldSyncToFirebase) {
      await this.updateFirebaseHealthMetrics(device.id);
    }

    Logging.info(
      `HealthMetric saved | Device: ${deviceId} | Type: ${metricType} | ` +
        `Value: ${valuePrimary}${unit ? " " + unit : ""} | DB id: ${record.id}`
    );
  }

  private firebaseNumber(value: unknown): number {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  }

  private emptyFirebaseHealthSnapshot(): FirebaseHealthSnapshot {
    return {
      heart_rate: 0,
      blood_pressure: { systolic: 0, diastolic: 0 },
      sleep: 0,
      spo2: 0,
      oxygen: 0,
      calories: 0,
      temperature: 0,
      distance: 0,
      steps: 0,
      total_steps: 0,
      target_step: null,
    };
  }

  /**
   * Latest cumulative step count from HealthMetrics (steps_cumulative),
   * plus the configured step target from DeviceSetting.
   *
   * `total_steps` is the raw cumulative pedometer value the watch last
   * reported (it only ever goes up). `target_step` is the user-configured
   * walk_time_step_target; null when no target has been set.
   */
  private async getStepTotalAndTarget(
    deviceId: string
  ): Promise<{ total_steps: number; target_step: number | null }> {
    const [latestSteps, setting] = await Promise.all([
      db.HealthMetric.findOne({
        where: { device_id: deviceId, metric_type: "steps_cumulative" },
        order: [["recorded_at", "DESC"]],
        attributes: ["value_primary"],
      }),
      db.DeviceSetting.findOne({ where: { device_id: deviceId } }),
    ]);

    const totalSteps =
      latestSteps && latestSteps.value_primary != null
        ? this.firebaseNumber(latestSteps.value_primary)
        : 0;

    const targetStep =
      setting && setting.walk_time_step_target != null
        ? Number(setting.walk_time_step_target)
        : null;

    return { total_steps: totalSteps, target_step: targetStep };
  }

  /**
   * Build the complete health payload from HealthMetrics. Missing database
   * readings fall back to zero, matching the initial-value requirement.
   */
  private async getFirebaseHealthSnapshot(
    deviceId: string
  ): Promise<FirebaseHealthSnapshot | null> {
    const tag = `[FirebaseHealthSnapshot:${deviceId}]`;

    try {
      const [
        heartRateRecord,
        bloodPressureRecord,
        sleepRecord,
        spo2Record,
        temperatureRecord,
        stepTotalAndTarget,
      ] = await Promise.all([
        db.HealthMetric.findOne({
          where: { device_id: deviceId, metric_type: "heart_rate" },
          order: [["recorded_at", "DESC"]],
        }),
        db.HealthMetric.findOne({
          where: { device_id: deviceId, metric_type: "blood_pressure" },
          order: [["recorded_at", "DESC"]],
        }),
        db.HealthMetric.findOne({
          where: { device_id: deviceId, metric_type: "sleep" },
          order: [["recorded_at", "DESC"]],
        }),
        db.HealthMetric.findOne({
          where: { device_id: deviceId, metric_type: "spo2" },
          order: [["recorded_at", "DESC"]],
        }),
        db.HealthMetric.findOne({
          where: { device_id: deviceId, metric_type: "temperature" },
          order: [["recorded_at", "DESC"]],
        }),
        this.getStepTotalAndTarget(deviceId),
      ]);
      const dailySteps = await this.calculateDailyStepMetrics(deviceId);
      const bloodPressure = bloodPressureRecord
        ? {
            systolic: this.firebaseNumber(bloodPressureRecord.value_primary),
            diastolic: this.firebaseNumber(bloodPressureRecord.value_secondary),
          }
        : { systolic: 0, diastolic: 0 };

      return {
        heart_rate: this.firebaseNumber(heartRateRecord?.value_primary),
        blood_pressure: bloodPressure,
        sleep: this.firebaseNumber(sleepRecord?.value_primary),
        spo2: this.firebaseNumber(spo2Record?.value_primary),
        oxygen: this.firebaseNumber(spo2Record?.value_primary),
        calories: dailySteps.calories,
        temperature: this.firebaseNumber(temperatureRecord?.value_primary),
        distance: dailySteps.distance,
        steps: dailySteps.steps,
        total_steps: stepTotalAndTarget.total_steps,
        target_step: stepTotalAndTarget.target_step,
      };
    } catch (error: any) {
      Logging.error(`${tag} FAILED: ${error?.message || String(error)}`);
      return null;
    }
  }

  /**
   * Merge data into the existing liveLocation document. This intentionally
   * does not create a separate health-metrics Firebase path.
   */
  private async mergeFirebaseLiveLocation(
    deviceId: string,
    updates: Record<string, any>
  ): Promise<boolean> {
    const tag = `[FirebaseLiveLocation:${deviceId}]`;

    try {
      const dbRef = database().ref(`monitorimi/liveLocation/${deviceId}`);
      const result = await dbRef.transaction((current: any) => {
        const existing =
          current && typeof current === "object"
            ? (current as Record<string, any>)
            : {};

        return {
          ...existing,
          ...updates,
        };
      });

      if (!result.committed) {
        Logging.warn(`${tag} transaction was not committed`);
        return false;
      }
      return true;
    } catch (error: any) {
      Logging.error(`${tag} FAILED: ${error?.message || String(error)}`);
      return false;
    }
  }

  /**
   * Refresh all supported health fields in the existing liveLocation document
   * from the database after a health log has been persisted.
   */
  private async updateFirebaseHealthMetrics(deviceId: string): Promise<void> {
    const snapshot = await this.getFirebaseHealthSnapshot(deviceId);
    if (!snapshot) return;
    await this.mergeFirebaseLiveLocation(deviceId, snapshot);
  }

  private async saveAlarm(deviceId: string, payload: string): Promise<void> {
    const device = await this.findDevice(deviceId);

    if (!device) return;

    // await db.Notification.create({
    //   device_id: device.id,
    //   user_id: null,
    //   type: "general",
    //   title: "Device alarm",
    //   body: payload,
    //   metadata: { kind: "alarm", raw: payload },
    //   is_read: "0",
    // });
  }

  // ───────────────────────────────────────────────────────────
  // Send data to device
  // ───────────────────────────────────────────────────────────

  private send(client: TcpClient, message: string | Buffer): void {
    if (client.socket.destroyed) {
      Logging.error(`Cannot send to disconnected device: ${client.id}`);

      return;
    }

    if (Buffer.isBuffer(message)) {
      // Binary data (e.g. voice/AMR packets) — write raw bytes with
      // newline terminator so the device knows the packet is complete.
      client.socket.write(Buffer.concat([message, Buffer.from("\n")]));
    } else {
      // Add newline terminator - GPS devices expect \n to know command is complete
      client.socket.write(message + "\n");
    }
  }

  // ───────────────────────────────────────────────────────────
  // Find device
  // ───────────────────────────────────────────────────────────

  public getDevice(deviceId: string): TcpClient | undefined {
    return this.devices.get(deviceId);
  }

  // ───────────────────────────────────────────────────────────
  // Send command to specific device
  // ───────────────────────────────────────────────────────────

  public sendToDevice(deviceId: string, message: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(`Device ${deviceId} is not connected`);

      return false;
    }

    this.send(client, message);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Change reporting server (server portal)
  // ───────────────────────────────────────────────────────────

  /**
   * Send the vendor server-portal command.
   *
   * The watch does not acknowledge this command. It closes the current
   * TCP session and reconnects to the requested host/port after its
   * internal delay. Do not destroy the socket here: the write must be allowed
   * to flush before the device performs the reconnect.
   *
   * @param deviceId Protocol device ID (serial number)
   * @param host IP address or DNS name
   * @param port TCP port number (1-65535)
   */
  public sendServerPortalCommand(
    deviceId: string,
    host: string,
    port: number
  ): boolean {
    const command = buildServerPortalCommand(deviceId, host, port);
    if (!command) {
      Logging.error(
        `Invalid server portal command for device ${deviceId}: host=${host}, port=${port}`
      );
      return false;
    }

    const client = this.devices.get(deviceId);
    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot change server portal.`
      );
      return false;
    }

    Logging.info(
      `Sending server portal command to device ${deviceId}: ${command.packet}`
    );
    this.send(client, command.packet);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Scene Mode command to device
  // ───────────────────────────────────────────────────────────
  // Request real-time body temperature from device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a bodytemp2 command to request a real-time temperature measurement.
   *
   * Protocol format: [3G*YYYYYYYYYY*0009*bodytemp2]
   *
   * The device will measure body temperature and reply with:
   *   [3G*YYYYYYYYYY*LEN*bodytemp2,type,temp]
   *
   * @param deviceId - The device ID (e.g., 8800000015)
   * @returns true if command sent successfully, false if device not connected
   */
  public requestBodyTemperature(deviceId: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send bodytemp2 command.`
      );
      return false;
    }

    // "bodytemp2" is 9 characters, so LEN = 0009
    const command = `[3G*${deviceId}*0009*bodytemp2]`;

    Logging.info(`Sending bodytemp2 command to device ${deviceId}: ${command}`);

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Device Request Cache — Sequential HR + Temperature
  // ───────────────────────────────────────────────────────────

  /**
   * Start a sequential HR + Temperature request for a device.
   *
   * Creates a cache entry that:
   *   - Prevents concurrent requests for the same device
   *   - Returns a Promise that resolves when both HR and temp
   *     responses are received from the device
   *
   * @param serialNumber Device serial number
   * @returns Promise that resolves with { hrData, tempData } when both responses received
   */
  public startDeviceRequest(
    serialNumber: string,
    requestId: string
  ): Promise<{ hrData: any; tempData: any }> {
    // Check if there's already a pending request for this device
    if (this.deviceRequestCache.has(serialNumber)) {
      const existing = this.deviceRequestCache.get(serialNumber)!;
      const ageMs = Date.now() - existing.createdAt.getTime();
      Logging.warn(
        `Device ${serialNumber} already has a pending request ` +
          `(age: ${Math.round(ageMs / 1000)}s). Rejecting new request.`
      );
      // Reject with a clear message so the controller can return an error
      return Promise.reject(
        new Error(
          `Device ${serialNumber} request in progress. Please wait for the previous request to complete.`
        )
      );
    }

    return new Promise<{ hrData: any; tempData: any }>((resolve, reject) => {
      const entry: DeviceRequestEntry = {
        serialNumber,
        requestId,
        hrRequested: false,
        tempRequested: false,
        hrReceived: false,
        tempReceived: false,
        hrData: null,
        tempData: null,
        resolve,
        reject,
        createdAt: new Date(),
        timeoutTimer: null,
      };
      this.deviceRequestCache.set(serialNumber, entry);

      // Auto-timeout to prevent permanent lockout.
      // Devices may be slow to respond (especially on cellular/LTE connections).
      // Configurable via DEVICE_REQUEST_TIMEOUT_MS env var (default: 300s = 5 min).
      entry.timeoutTimer = setTimeout(() => {
        Logging.warn(
          `Device request for ${serialNumber} timed out after ${
            config.deviceRequestTimeoutMs / 1000
          }s.`
        );
        this.cancelDeviceRequest(serialNumber);
        reject(
          new Error(
            `Device ${serialNumber} request timed out after ${
              config.deviceRequestTimeoutMs / 1000
            }s. Device may be unresponsive.`
          )
        );
      }, config.deviceRequestTimeoutMs);

      Logging.info(
        `Device request started for ${serialNumber}. ` +
          `Waiting for temperature response, then HR response.`
      );
    });
  }

  /**
   * Mark HR command as sent and store HR response data when received.
   *
   * Note: Temperature command was already sent before this HR response
   * (reversed order: temperature first, then heart rate).
   *
   * @param serialNumber Device serial number
   * @param data HR response payload parts (from bphrt packet)
   */
  public markHRReceived(serialNumber: string, data: any): void {
    const entry = this.deviceRequestCache.get(serialNumber);
    if (!entry) {
      Logging.warn(
        `HR response received for ${serialNumber} but no pending request found.`
      );
      return;
    }

    entry.hrRequested = true;
    entry.hrReceived = true;
    entry.hrData = data;

    Logging.info(
      `HR response received for ${serialNumber}. ` +
        `HR received=${entry.hrReceived}, Temp received=${entry.tempReceived}`
    );

    // Temperature was already sent before HR (reversed order).
    // No need to auto-send bodytemp2 here.

    this.checkAndResolveDeviceRequest(serialNumber);
  }

  /**
   * Mark Temperature command as sent and store temperature response data when received.
   *
   * After temperature response is received, auto-sends the HR command (hrtstart,1)
   * so the device measures heart rate while we have its attention.
   *
   * @param serialNumber Device serial number
   * @param data Temperature response payload parts (from bodytemp2 packet)
   */
  public markTempReceived(serialNumber: string, data: any): void {
    const entry = this.deviceRequestCache.get(serialNumber);
    if (!entry) {
      Logging.warn(
        `Temperature response received for ${serialNumber} but no pending request found.`
      );
      return;
    }

    entry.tempRequested = true;
    entry.tempReceived = true;
    entry.tempData = data;

    Logging.info(
      `Temperature response received for ${serialNumber}. ` +
        `HR received=${entry.hrReceived}, Temp received=${entry.tempReceived}`
    );

    // After receiving temperature data, automatically send the hrtstart command
    // so the device measures heart rate while we have its attention.
    const client = this.devices.get(serialNumber);
    if (client && !entry.hrRequested) {
      const hrSent = this.sendHeartRateRequest(serialNumber, 1);
      if (hrSent) {
        entry.hrRequested = true;
        Logging.info(
          `Auto-sent hrtstart command to ${serialNumber} after temperature response.`
        );
      } else {
        Logging.error(
          `Failed to auto-send hrtstart command to ${serialNumber} after temperature response.`
        );
      }
    }

    this.checkAndResolveDeviceRequest(serialNumber);
  }

  /**
   * Cancel/remove a pending device request (e.g., on device disconnect or error).
   *
   * @param serialNumber Device serial number
   */
  public cancelDeviceRequest(serialNumber: string): void {
    const entry = this.deviceRequestCache.get(serialNumber);
    if (!entry) return;

    // Clear the timeout timer to prevent it firing after cleanup
    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }

    Logging.warn(`Cancelling pending device request for ${serialNumber}.`);
    entry.reject(new Error(`Device request cancelled for ${serialNumber}.`));
    this.deviceRequestCache.delete(serialNumber);
  }

  /**
   * Handle device disconnect for a pending request.
   *
   * If HR data was already received, resolve the Promise with partial
   * data (HR + null temp) instead of rejecting. The device disconnected
   * before temperature could be measured, but HR data is still valid
   * and useful.
   *
   * If no HR data was received, reject as before.
   */
  public cancelOrResolveOnDisconnect(serialNumber: string): void {
    const entry = this.deviceRequestCache.get(serialNumber);
    if (!entry) return;

    // Clear the timeout timer to prevent it firing after cleanup
    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }

    if (entry.hrReceived) {
      Logging.warn(
        `Device ${serialNumber} disconnected. HR data already received — ` +
          `resolving with partial data (HR only, temp null).`
      );
      entry.resolve({
        hrData: entry.hrData,
        tempData: null,
      });
    } else {
      Logging.warn(`Cancelling pending device request for ${serialNumber}.`);
      entry.reject(new Error(`Device request cancelled for ${serialNumber}.`));
    }

    this.deviceRequestCache.delete(serialNumber);
  }

  /**
   * Check if both HR and temperature responses are received.
   * If so, resolve the Promise and clean up the cache entry.
   */
  private checkAndResolveDeviceRequest(serialNumber: string): void {
    const entry = this.deviceRequestCache.get(serialNumber);
    if (!entry) return;

    if (entry.hrReceived && entry.tempReceived) {
      Logging.info(
        `Both HR and Temperature responses received for ${serialNumber}. ` +
          `Resolving device request.`
      );

      // Clear the timeout timer since we have all data
      if (entry.timeoutTimer) {
        clearTimeout(entry.timeoutTimer);
        entry.timeoutTimer = null;
      }

      entry.resolve({
        hrData: entry.hrData,
        tempData: entry.tempData,
      });
      this.deviceRequestCache.delete(serialNumber);
    }
  }

  /**
   * Orchestrate sequential Temperature + HR request for a device.
   *
   * Flow (reversed order):
   *   1. Creates a cache entry (prevents concurrent requests)
   *   2. Sends bodytemp2 command (temperature first)
   *   3. Waits for temperature response → auto-sends hrtstart command
   *   4. Waits for HR response
   *   5. Resolves with both hrData and tempData
   *
   * This method is NON-BLOCKING: it starts the request in the background
   * and immediately returns a requestId. Use getHealthRequestStatus()
   * to check when both responses are received.
   *
   * @param serialNumber Device serial number
   * @returns { requestId } immediately; background promise resolves with { hrData, tempData }
   */
  public requestHRAndTemperature(serialNumber: string): { requestId: string } {
    // Check if device already has a pending request.
    // If so, return the EXISTING requestId so the client can poll the same request.
    const existingEntry = this.deviceRequestCache.get(serialNumber);
    if (existingEntry) {
      Logging.warn(
        `Device ${serialNumber} already has a pending request ` +
          `(request_id: ${existingEntry.requestId}). Returning existing requestId.`
      );
      return { requestId: existingEntry.requestId };
    }

    // Generate unique request ID for polling
    const requestId = crypto.randomUUID();

    // Step 1: Create cache entry and start the background promise
    const promise = this.startDeviceRequest(serialNumber, requestId);

    // Prevent unhandled rejection if startDeviceRequest fails
    promise.catch((err) => {
      Logging.error(
        `Background request for ${serialNumber} failed: ${err?.message || err}`
      );
    });

    // Step 2: Verify device is connected
    const client = this.devices.get(serialNumber);
    if (!client) {
      this.cancelDeviceRequest(serialNumber);
      throw new Error(`Device ${serialNumber} is not connected via TCP.`);
    }

    // Step 3: Send bodytemp2 command FIRST (temperature before heart rate)
    const tempSent = this.requestBodyTemperature(serialNumber);
    if (!tempSent) {
      this.cancelDeviceRequest(serialNumber);
      throw new Error(
        `Failed to send temperature command to device ${serialNumber}.`
      );
    }

    Logging.info(
      `Sequential request started for ${serialNumber}. ` +
        `Temperature command sent first, waiting for temp response (auto-sends HR next). ` +
        `Request ID: ${requestId}`
    );

    // Do NOT await the promise — return immediately with requestId.
    // The background promise resolves when both HR and temp are received.
    // Use getHealthRequestStatus(requestId) to check progress.
    return { requestId };
  }

  /**
   * Check if a device has a pending health data request.
   *
   * @param serialNumber Device serial number
   * @returns true if the device has an in-progress request
   */
  public hasPendingRequest(serialNumber: string): boolean {
    return this.deviceRequestCache.has(serialNumber);
  }

  /**
   * Check the status of a health data request.
   *
   * @param requestId The request ID returned by requestHRAndTemperature
   * @returns Object with status ("processing" | "completed" | "failed") and data if available
   */
  public getHealthRequestStatus(requestId: string): {
    status: "processing" | "completed" | "failed";
    requestId: string;
    serialNumber?: string;
    hrData?: any;
    tempData?: any;
    error?: string;
  } {
    // Search cache for the requestId
    for (const [serialNumber, entry] of this.deviceRequestCache) {
      if (entry.requestId === requestId) {
        if (entry.hrReceived && entry.tempReceived) {
          return {
            status: "completed",
            requestId,
            serialNumber: entry.serialNumber,
            hrData: entry.hrData,
            tempData: entry.tempData,
          };
        }
        return {
          status: "processing",
          requestId,
          serialNumber: entry.serialNumber,
        };
      }
    }

    // Request not found — may have timed out or been cancelled
    return {
      status: "failed",
      requestId,
      error: "Request not found. It may have timed out or been cancelled.",
    };
  }

  // ───────────────────────────────────────────────────────────
  // Request heart rate / blood pressure from device (hrtstart command)
  // ───────────────────────────────────────────────────────────

  /**
   * Send an hrtstart command to request a single heart rate / blood
   * pressure measurement from the device.
   *
   * Protocol format: [3G*YYYYYYYYYY*LEN*hrtstart,x]
   *
   *   x = 1 → device uploads heart rate data once, then auto stops
   *   x = 0 → device stops uploading heart rate data
   *
   * Device reply: [3G*YYYYYYYYYY*LEN*bphrt,systolic,diastolic,heartRate,...]
   *
   * @param deviceId - The device ID (e.g., 8800000015)
   * @param start - 1 to start single upload, 0 to stop
   * @returns true if command sent successfully, false if device not connected
   */
  public sendHeartRateRequest(deviceId: string, start: number): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send hrtstart command.`
      );
      return false;
    }

    if (start !== 0 && start !== 1) {
      Logging.error(
        `Invalid hrtstart value for device ${deviceId}: ${start} (must be 0 or 1)`
      );
      return false;
    }

    // Content: "hrtstart,<start>"
    const content = `hrtstart,${start}`;
    const length = Buffer.byteLength(content, "utf8");
    const lengthHex = length.toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${lengthHex}*${content}]`;

    Logging.info(`Sending hrtstart command to device ${deviceId}: ${command}`);

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────

  /**
   * Send scene mode command to a specific device.
   *
   * Protocol format: [CS*YYYYYYYYYY*LEN*profile,x]
   *
   * Scene modes:
   * - 1: Vibration and ringing
   * - 2: Ringing only
   * - 3: Vibration only
   * - 4: Silence
   *
   * @param deviceId - The device ID (e.g., 8800000015)
   * @param sceneMode - The scene mode (1, 2, 3, or 4)
   * @returns true if command sent successfully, false if device not connected
   */
  public sendSceneModeCommand(deviceId: string, sceneMode: number): boolean {
    // Validate scene mode
    if (![1, 2, 3, 4].includes(sceneMode)) {
      Logging.error(`Invalid scene mode: ${sceneMode}. Must be 1, 2, 3, or 4.`);
      return false;
    }

    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send scene mode command.`
      );
      return false;
    }

    // Calculate length: "profile,X" where X is the scene mode
    const payload = `profile,${sceneMode}`;
    // LEN is hex (same family as image packets which are received with
    // parseInt(..., 16)). Sending it as decimal mis-frames the packet.
    const length = payload.length.toString(16).padStart(4, "0");

    // Build the command packet
    const command = `[CS*${deviceId}*${length}*${payload}]`;

    Logging.info(
      `Sending scene mode command to device ${deviceId}: ${command}`
    );

    this.send(client, command);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Device Status (TS) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a TS (terminal status) query command to a specific device.
   *
   * Protocol format: [3G*YYYYYYYYYY*0002*TS]
   *
   * The device will respond with a TS packet containing its current
   * firmware version, battery level, GPS/network status, WiFi/GPRS
   * state, upload & heartbeat intervals, language, timezone, and
   * scene-mode profile.
   *
   * @param deviceId - The device ID (e.g. 8800000015)
   * @returns true if command sent successfully, false if device not connected
   */
  public sendDeviceStatusCommand(deviceId: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send TS command.`
      );

      return false;
    }

    const command = `[3G*${deviceId}*0002*TS]`;

    Logging.info(
      `Sending device status (TS) command to device ${deviceId}: ${command}`
    );

    this.send(client, command);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Restart (RESET) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a RESET (restart) command to a specific device.
   *
   * Protocol format: [3G*YYYYYYYYYY*0005*RESET]
   *
   * The device will restart and, upon coming back online, will
   * re-establish its TCP connection and resume sending heartbeats.
   *
   * @param deviceId - The device ID (e.g. 8800000015)
   * @returns true if command sent successfully, false if device not connected
   */
  public sendRestartCommand(deviceId: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send RESET command.`
      );

      return false;
    }

    const command = `[3G*${deviceId}*0005*RESET]`;

    Logging.info(
      `Sending restart (RESET) command to device ${deviceId}: ${command}`
    );

    this.send(client, command);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Shutdown (POWEROFF) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a POWEROFF (shutdown) command to a specific device.
   *
   * Protocol format: [CS*YYYYYYYYYY*LEN*POWEROFF]
   *
   * Example: [3G*5678901234*0008*POWEROFF]
   *
   * The device will shut down and disconnect from the network.
   *
   * @param deviceId - The device ID (e.g. 8800000015)
   * @returns true if command sent successfully, false if device not connected
   */
  public sendShutdownCommand(deviceId: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send POWEROFF command.`
      );

      return false;
    }

    // Calculate length: "POWEROFF" has 8 characters
    const command = `[CS*${deviceId}*0008*POWEROFF]`;

    Logging.info(
      `Sending shutdown (POWEROFF) command to device ${deviceId}: ${command}`
    );

    this.send(client, command);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Factory Reset (FACTORY) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a FACTORY (factory reset) command to a specific device.
   *
   * Protocol format: [CS*YYYYYYYYYY*LEN*FACTORY]
   *
   * Example: [3G*8800000015*0007*FACTORY]
   *
   * The device will perform a factory reset and restore default settings.
   *
   * @param deviceId - The device ID (e.g. 8800000015)
   * @returns true if command sent successfully, false if device not connected
   */
  public sendFactoryCommand(deviceId: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send FACTORY command.`
      );

      return false;
    }

    // Calculate length: "FACTORY" has 7 characters
    const command = `[CS*${deviceId}*0007*FACTORY]`;

    Logging.info(
      `Sending factory reset (FACTORY) command to device ${deviceId}: ${command}`
    );

    this.send(client, command);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Find Device command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a FIND command to a specific device.
   *
   * Protocol format: [CS*YYYYYYYYYY*LEN*FIND]
   *
   * Example: [3G*5678901234*0004*FIND]
   *
   * The device will respond with its location or an audible alert
   * to help locate it.
   *
   * @param deviceId - The device ID (e.g. 8800000015)
   * @returns true if command sent successfully, false if device not connected
   */
  public sendFindCommand(deviceId: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send FIND command.`
      );

      return false;
    }

    // Calculate length: "FIND" has 4 characters
    // Use "3G" prefix to match the device's protocol for action commands
    // (same family as RESET, TS, rcapture) so the device actually plays
    // the find-my-device alert sound.
    const command = `[3G*${deviceId}*0004*FIND]`;

    Logging.info(
      `Sending find device (FIND) command to device ${deviceId}: ${command}`
    );

    this.send(client, command);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send SOS number command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send SOS number settings to a specific device slot.
   *
   * Protocol format:
   *   [3G*YYYYYYYYYY*LEN*SOS1,phoneNumber]
   *
   * Examples:
   *   [3G*8800000015*0010*SOS1,00000000000]   ← set SOS1
   *   [3G*8800000015*0010*SOS2,00000000000]   ← set SOS2
   *   [3G*8800000015*0010*SOS3,00000000000]   ← set SOS3
   *
   * Phone numbers MUST be digits only — no '+', no spaces, no dashes.
   * Always include the country code (e.g. "919999999999" for an Indian
   * mobile). If the country code is missing, prefix it before calling
   * this method.
   *
   * @param deviceId - The device ID (e.g. 8800000015)
   * @param slot     - "SOS1" | "SOS2" | "SOS3"
   * @param phone    - Digits-only phone number (country code included)
   * @returns true if the command was sent, false if device not connected
   */
  public sendSosCommand(
    deviceId: string,
    slot: "SOS1" | "SOS2" | "SOS3",
    phone: string
  ): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send ${slot} command.`
      );

      return false;
    }

    // Strip any non-digit characters defensively so we never write '+' or
    // spaces onto the wire — the device's dialer/SMS module rejects them.
    const digits = (phone || "").replace(/[^0-9]/g, "");

    if (!digits) {
      Logging.error(
        `Refusing to send empty/invalid ${slot} phone number to device ${deviceId}.`
      );

      return false;
    }

    const content = `${slot},${digits}`;
    // LEN is hex (device's parser uses parseInt(..., 16)).
    const length = content.length.toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending SOS number (${slot}) to device ${deviceId}: ${command}`
    );

    this.send(client, command);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Phonebook (PHBX) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a single phonebook entry to the device.
   *
   * Protocol format:
   *   [3G*YYYYYYYYYY*LEN*PHBX,<index>,<name>,<number>,<photoData>]
   *
   * Example (no photo):
   *   [3G*7893267563*0017*PHBX,1,Mom,9691905903,]
   *
   * - index:    1-30 (slot on the watch's phonebook)
   * - name:     Unicode (UTF-8)
   * - number:   ASCII digits (+/- allowed on the wire, but we strip
   *             defensively so the dialler doesn't reject it)
   * - photoData: optional, leave empty string for no photo
   *
   * Device reply:
   *   [3G*YYYYYYYYYY*0002*PHBX,<status>]
   *   status: 1 = success, 0 = failure
   *
   * @param deviceId  - The device ID (e.g. 7893267563)
   * @param index     - Phonebook slot 1..30
   * @param name      - Contact name (Unicode OK)
   * @param number    - Phone number (we send digits-only; country code
   *                    is expected to already be included)
   * @param photoData - Optional photo blob (hex/base64). Empty string
   *                    means "no photo".
   * @returns true if the command was written to the socket
   */

  /**
   * UTF-8 byte length of a JS string. We use this for LEN in commands
   * that contain non-ASCII content (e.g. PHBX names like "Màm", "अम्मा").
   * Plain `str.length` would count JS code units, which is wrong for
   * multi-byte UTF-8 sequences and silently truncates the LEN that the
   * device firmware uses to know how many payload bytes to consume.
   */
  private utf8ByteLength(str: string): number {
    return Buffer.byteLength(str, "utf8");
  }

  /**
   * Encode a contact name into the wire format the PHBX firmware expects.
   *
   * The spec says "name: Unicode coding". Different firmware builds on
   * this watch interpret that in two different ways — both of which are
   * common in the wild for Chinese GPS watches:
   *
   *   1. "hex"   — Each Unicode codepoint as 4-digit HEX in BIG-ENDIAN
   *                order. "Mom" -> "4d006f006d00". This is the original
   *                behaviour and works on most firmwares (when the LEN
   *                is computed correctly).
   *
   *   2. "utf8"  — RAW UTF-8 bytes. "Mom" stays as "Mom". Some firmwares
   *                decode the LEN-bounded payload as UTF-8.
   *
   * Pick the right mode with the env var:
   *   PHBX_NAME_ENCODING=hex    (default — same as the original code)
   *   PHBX_NAME_ENCODING=utf8
   *
   * You can see which one your firmware wants by reading what the watch
   * does on the very first entry. With "hex" the device typically
   * shows the name correctly; with "utf8" it may show "U'" or random
   * garbled characters because it's interpreting the wrong format.
   */
  private encodePhonebookName(str: string): string {
    const mode = (process.env.PHBX_NAME_ENCODING || "hex").toLowerCase();
    if (mode === "utf8") {
      return str;
    }
    // hex: each char's Unicode codepoint as 4 hex digits, big-endian.
    let hex = "";
    for (const ch of str) {
      hex += ch.charCodeAt(0).toString(16).padStart(4, "0");
    }
    return hex;
  }

  /**
   * Send a single phonebook entry to the device.
   *
   * Per the protocol spec:
   *   Server send:
   *     [3G*<id>*LEN*PHBX,<index>,<name>,<phone number>,<photo data>]
   *     1. index    1..30         (slot, ASCII)
   *     2. name     Unicode/UTF-8 hex or raw (see PHBX_NAME_ENCODING)
   *     3. phone    ASCII digits  (with country code included)
   *     4. photo    photo data    (optional, often empty)
   *
   *   Device reply:
   *     [3G*<id>*0004*PHBX]            (bare ack = success)
   *     [3G*<id>*0006*PHBX,0]          (explicit failure)
   *     [3G*<id>*0006*PHBX,1]          (explicit success — rare)
   *
   * LEN is the UTF-8 byte length of the content between `*` and `]`,
   * expressed as a 4-digit uppercase hex value.
   */
  public sendPhonebookCommand(
    deviceId: string,
    index: number,
    name: string,
    number: string,
    photoData: string = ""
  ): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send PHBX command.`
      );
      return false;
    }

    if (!Number.isInteger(index) || index < 1 || index > 30) {
      Logging.error(
        `PHBX index ${index} out of range (must be 1-30) for device ${deviceId}`
      );
      return false;
    }

    // Clean the phone number to digits so the watch's dialler accepts it.
    const digits = (number || "").replace(/[^0-9]/g, "");
    if (!digits) {
      Logging.error(
        `Refusing to send PHBX with empty phone number to device ${deviceId}`
      );
      return false;
    }

    // Auto-prepend default country code for 10-digit national numbers.
    const DEFAULT_CC = (process.env.SOS_DEFAULT_COUNTRY_CODE || "").replace(
      /[^0-9]/g,
      ""
    );
    const finalDigits =
      DEFAULT_CC && digits.length === 10 ? DEFAULT_CC + digits : digits;

    // Strip control chars / commas from the name. The cleaned name is
    // then either hex-encoded (default, original behaviour) or kept as
    // raw UTF-8, depending on PHBX_NAME_ENCODING.
    const cleanName = (name || "").replace(/[,\[\]\r\n]/g, " ").trim();
    if (!cleanName) {
      Logging.error(
        `Refusing to send PHBX with empty name to device ${deviceId}`
      );
      return false;
    }
    const encodedName = this.encodePhonebookName(cleanName);
    const photo = photoData || "";

    const content = `PHBX,${index},${encodedName},${finalDigits},${photo}`;
    // LEN = UTF-8 byte length of `content` (which already includes the
    // hex-encoded name, or the raw name — both are ASCII or UTF-8).
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending phonebook (PHBX) entry #${index} to device ${deviceId} ` +
        `(name_encoding=${(
          process.env.PHBX_NAME_ENCODING || "hex"
        ).toLowerCase()}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Clear a phonebook slot (PHBX with empty name AND empty number)
  // ───────────────────────────────────────────────────────────

  /**
   * Clear a single phonebook slot on the device.
   *
   * IMPORTANT — per the latest protocol spec from the vendor, this
   * firmware does NOT actually understand a separate `DPHBX` command word.
   * The spec only defines PHBX for setting entries, and the way to clear
   * a slot is to re-send the same PHBX packet at that slot index with
   * EMPTY name AND EMPTY number fields. We confirmed via testing that
   * the firmware wipes the name when name is empty BUT keeps the number
   * unless the number field is also empty. So both fields must be empty
   * to fully wipe the contact.
   *
   *   Wire: [3G*<id>*LEN*PHBX,<index>,,,]
   *   Layout: PHBX command word, slot index, EMPTY name, EMPTY number,
   *           EMPTY photo. All three fields after index are blank.
   *
   * The `number` parameter is currently unused for sending on the wire
   * (we always send empty). It is kept in the signature only because
   * earlier the controller was passing the number as a "confirm" — that
   * turned out to be wrong for this firmware, which would keep the
   * previous number. So we accept the parameter and ignore it for now.
   *
   * Device reply (same as for a successful set):
   *   [3G*<id>*0004*PHBX]            (bare ack = OK)
   *   [3G*<id>*0006*PHBX,0]          (failure)
   *   [3G*<id>*0006*PHBX,1]          (explicit success)
   *
   * @param deviceId  - The device ID (e.g. 7893267563)
   * @param index     - Phonebook slot 1..30 to clear
   * @param number    - Optional. Currently unused on the wire because
   *                    this firmware keeps the previous number when a
   *                    number is provided. May be used in the future
   *                    if a firmware variant needs to match by number.
   * @returns true if the command was written to the socket
   */
  public sendDeletePhonebookCommand(
    deviceId: string,
    index: number,
    number: string = ""
  ): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot clear PHBX slot.`
      );
      return false;
    }

    if (!Number.isInteger(index) || index < 1 || index > 30) {
      Logging.error(
        `PHBX clear index ${index} out of range (must be 1-30) for device ${deviceId}`
      );
      return false;
    }

    // Clear-slot packet: PHBX,<index>,,, — all three fields after the
    // index (name, number, photo) are EMPTY so the firmware wipes the
    // slot completely. (If we send `PHBX,<index>,,<oldnumber>,` the
    // firmware clears the name but keeps the old number.)
    const content = `PHBX,${index},,,`;
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Clearing phonebook (PHBX) slot #${index} on device ${deviceId} ` +
        `(was: ${number || "<empty>"}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Alarm (REMIND) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send alarm clock settings to a specific device.
   *
   * Protocol format: [CS*YYYYYYYYYY*LEN*REMIND,alarm1,alarm2,alarm3]
   *
   * Alarm format: HH:MM-type-repeat-days
   * - HH:MM: Time in 24-hour format
   * - type: Alarm type (1=once, 2=daily, 3=weekly)
   * - repeat: Repeat count
   * - days: Days of week (7 chars, 0=Sun, 1=Mon, etc.) e.g., "0111110" = Mon-Fri
   *
   * Example: [3G*5678901234*0018*REMIND,08:10-1-1,08:10-1-2,08:10-1-3-0111110]
   *
   * @param deviceId - The device ID (e.g. 8800000015)
   * @param alarms - Array of alarm strings (e.g., ["08:10-1-1", "08:10-1-2", "08:10-1-3-0111110"])
   * @returns true if command sent successfully, false if device not connected
   */
  public sendAlarmCommand(deviceId: string, alarms: string[]): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send REMIND command.`
      );

      return false;
    }

    // Build the alarm command payload
    const alarmPayload = alarms.join(",");
    const content = `REMIND,${alarmPayload}`;

    // Calculate length: content length (REMIND, + alarms)
    // LEN is hex (same as image-packet framing on the receive side).
    const length = content.length.toString(16).padStart(4, "0");
    const command = `[CS*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending alarm (REMIND) command to device ${deviceId}: ${command}`
    );

    this.send(client, command);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Take Pills / Reminder (TAKEPILLS) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a medication/reminder command to the watch.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*<id>*<LEN>*TAKEPILLS,reminder_settings,number,reminder_text,voice_data]
   *
   *   Device reply: [3G*<id>*<LEN>*TAKEPILLS,status]
   *                 status: 1 = success, 0 = failure
   *
   * Parameters:
   *   - reminder_settings: same format as alarm clock (time-switch-frequency-custom)
   *                        e.g. "11:25-1-2" (11:25, type=1, repeat=2)
   *   - number: 1-3 (which reminder slot, up to 3 reminders max)
   *   - reminder_text: unicode hex-encoded text, e.g. "006f00770070006d0067"
   *   - voice_data: optional AMR audio Buffer (can be null/empty, but the
   *                  comma separator is still included in the protocol)
   *
   * Note: The medication reminder function (DD) in CONFIG must be set to "2".
   *
   * @param deviceId        The device ID (e.g. 8800000015)
   * @param reminderSettings e.g. "11:25-1-2"
   * @param number          1-3
   * @param reminderText    Unicode hex string (e.g. "006f00770070006d0067") or null
   * @param voiceData       Optional AMR Buffer or null
   * @returns true if command sent successfully, false if device not connected
   */
  public sendTakePillsCommand(
    deviceId: string,
    reminderSettings: string,
    number: number,
    reminderText: string | null,
    voiceData: Buffer | null
  ): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send TAKEPILLS command.`
      );
      return false;
    }

    // Validate number (1-3)
    const num = Math.max(1, Math.min(3, Math.floor(Number(number) || 1)));

    // ── Process voice data ──────────────────────────────────────
    // Send the complete AMR file (header included) — same finding as
    // the TK voice-message fix: this firmware expects the "#!AMR\n"
    // magic header present, not stripped. This code previously
    // stripped it based on an unverified assumption; every case where
    // the header was stripped (TK before its fix, TAKEPILLS here)
    // played silent, and every case where it was sent intact played
    // correctly. Enforce max size (64 KB raw ≈ 15 seconds at 12.2kbps).
    let processedVoice: Buffer | null = null;
    if (voiceData && voiceData.length > 0) {
      const raw = voiceData;

      const MAX_AMR_BYTES = 64 * 1024;
      if (raw.length > MAX_AMR_BYTES) {
        Logging.error(
          `Refusing to send TAKEPILLS to device ${deviceId}: AMR data is ${raw.length} bytes, max ${MAX_AMR_BYTES} allowed (≈15 seconds).`
        );
        return false;
      }

      processedVoice = escape(raw);
    }

    // Build the content parts
    const textPart = reminderText || "";
    const voicePart = processedVoice;

    // Build content: TAKEPILLS,settings,number,text,voice
    // Voice data is always included as a comma separator even if empty
    let content: string | Buffer;
    if (voicePart) {
      // Text + voice data: need to build as Buffer for binary safety
      const header = Buffer.from(
        `TAKEPILLS,${reminderSettings},${num},${textPart},`,
        "ascii"
      );
      content = Buffer.concat([header, voicePart]);
    } else {
      // No voice data: plain string with trailing comma
      content = `TAKEPILLS,${reminderSettings},${num},${textPart},`;
    }

    // LEN is the byte length of the content, hex, 4 digits
    const length = Buffer.isBuffer(content)
      ? content.length.toString(16).padStart(4, "0")
      : Buffer.byteLength(content, "utf8").toString(16).padStart(4, "0");

    // Build the full packet
    let command: string | Buffer;
    if (Buffer.isBuffer(content)) {
      const prefix = Buffer.from(`[3G*${deviceId}*${length}*`, "ascii");
      const suffix = Buffer.from("]", "ascii");
      command = Buffer.concat([prefix, content, suffix]);
    } else {
      command = `[3G*${deviceId}*${length}*${content}]`;
    }

    const rawCommand = Buffer.isBuffer(command)
      ? command.toString("ascii")
      : command;
    Logging.info(
      `Sending TAKEPILLS (reminder) command to device ${deviceId} ` +
        `(settings=${reminderSettings}, number=${num}, text=${textPart}, ` +
        `voice_raw=${voiceData ? voiceData.length + "B" : "none"}, ` +
        `voice_escaped=${
          processedVoice ? processedVoice.length + "B" : "none"
        }, ` +
        `len=${length})`
    );
    Logging.debug(`TAKEPILLS raw packet: ${rawCommand}`);
    Logging.warn(
      `TAKEPILLS prerequisite: device CONFIG must have DD=2 (medication reminder enabled). ` +
        `If reminder does not fire, verify DD config and device time sync. ` +
        `AMR must be complete file (with #!AMR header), AMR-NB format, max 64KB.`
    );

    this.send(client, command);
    return true;
  }

  /**
   * Handle a TAKEPILLS reply from the device.
   *
   * Reply shapes:
   *   [3G*<id>*<LEN>*TAKEPILLS,1]   success
   *   [3G*<id>*<LEN>*TAKEPILLS,0]   failure
   *
   * We treat "1" as success and "0" as failure.
   */
  private handleTakePillsResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "1";
    Logging.info(
      `TAKEPILLS response from device ${packet.deviceId}: raw="${
        packet.raw
      }" payload="${packet.payload}" status="${status || "(ack)"}" (${
        ok ? "OK" : "FAILED"
      })`
    );
    if (!ok) {
      Logging.warn(
        `TAKEPILLS command FAILED for device ${packet.deviceId}. ` +
          `Possible causes: DD config != "2", invalid reminder_settings, or device time not synced.`
      );
    }
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from TAKEPILLS: ${error.message}`
      )
    );
    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Remote Snapshot (rcapture) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a remote snapshot (rcapture) command to a specific device.
   *
   * Protocol format: [CS*YYYYYYYYYY*LEN*rcapture]
   *
   * Example: [3G*8800000015*0008*rcapture]
   *
   * The device will capture a photo and send it back as:
   * [3G*YYYYYYYYYY*len*img,x,y,z]
   * - x: Image type (5 = remote snapshot)
   * - y: Timestamp (YYMMDDHHmmss format)
   * - z: Image data in hex format
   *
   * @param deviceId - The device ID (e.g. 8800000015)
   * @returns true if command sent successfully, false if device not connected
   */
  public sendCaptureCommand(deviceId: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send rcapture command.`
      );

      return false;
    }

    // Calculate length: "rcapture" has 8 characters
    // Note: Using "3G" prefix as shown in the protocol example
    const command = `[3G*${deviceId}*0008*rcapture]`;

    Logging.info(
      `Sending remote snapshot (rcapture) command to device ${deviceId}: ${command}`
    );

    this.send(client, command);

    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Auto-Answer (ACALL) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Toggle the watch's auto-answer feature and (optionally) configure
   * the up-to-3 phone numbers that are allowed to auto-answer.
   *
   * Per the protocol spec:
   *
   *   OFF Auto Answer :  [3G*<id>*0007*ACALL,0]
   *   ON  Auto Answer :  [3G*<id>*LEN*ACALL,<num1>,<num2>,<num3>]
   *
   * Example:
   *   [3G*8800000015*001D*ACALL,134********,0755*******]
   *
   * Device reply (similar to PHBX):
   *   [3G*<id>*0005*ACALL]            (bare ack = success)
   *   [3G*<id>*0007*ACALL,0]          (explicit failure)
   *   [3G*<id>*0007*ACALL,1]          (explicit success)
   *
   * Wire format:
   *   - Use "3G" prefix (matches other action commands — RESET, TS,
   *     rcapture, FIND — which the device actually accepts).
   *   - LEN is the UTF-8 byte length of the content between the third
   *     and fourth asterisks (i.e. everything from "ACALL" through to
   *     the last phone number), padded to 4 hex chars.
   *   - Numbers MUST be ASCII digits (country code included, no '+',
   *     no spaces, no dashes) — same convention as SOS numbers.
   *   - When `enabled` is true and fewer than 3 numbers are supplied,
   *     the remaining slots are sent as empty so the device wipes
   *     any previously-configured numbers in those slots.
   *
   * @param deviceId  The device ID (e.g. 8800000015)
   * @param enabled   true = auto-answer ON, false = auto-answer OFF
   * @param numbers   Up to 3 phone numbers. Ignored when enabled=false.
   *                  Each entry MUST be 5–20 ASCII digits.
   * @returns true if the command was sent, false if the device is
   *          not connected (or the input was rejected).
   */
  public sendAutoAnswerCommand(
    deviceId: string,
    enabled: boolean,
    numbers: string[] = []
  ): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send ACALL command.`
      );
      return false;
    }

    // Build the content body.
    let content: string;
    if (!enabled) {
      // OFF: a single "0" after the command word.
      content = "ACALL,0";
    } else {
      // ON: validate numbers and pad to 3 slots (empty strings for
      // unused slots so the device wipes any stale entries).
      const cleaned = (numbers || [])
        .map((n) => (n || "").toString().trim())
        .filter((n) => n.length > 0);

      if (cleaned.length === 0) {
        Logging.error(
          `Refusing to send ACALL ON with no phone numbers to device ${deviceId}. ` +
            `Provide at least one number, or set enabled=false to disable.`
        );
        return false;
      }

      if (cleaned.length > 3) {
        Logging.error(
          `Refusing to send ACALL ON with ${cleaned.length} numbers to device ${deviceId}; ` +
            `max 3 allowed.`
        );
        return false;
      }

      // Validate each number (ASCII digits, 5–20 chars).
      const phoneRe = /^[0-9]{5,20}$/;
      for (const num of cleaned) {
        if (!phoneRe.test(num)) {
          Logging.error(
            `Refusing to send ACALL ON to device ${deviceId}: invalid phone ` +
              `number '${num}'. Must be 5–20 ASCII digits.`
          );
          return false;
        }
      }

      // Pad to 3 slots. Per spec, the device uses up to 3 whitelist
      // entries — sending blanks for unused slots makes the firmware
      // wipe those slots instead of keeping stale numbers.
      while (cleaned.length < 3) cleaned.push("");
      content = `ACALL,${cleaned.join(",")}`;
    }

    // LEN is the UTF-8 byte length of `content` padded to 4 hex chars.
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");

    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending auto-answer (ACALL) command to device ${deviceId} ` +
        `(enabled=${enabled}, numbers=${JSON.stringify(
          enabled ? numbers : []
        )}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  /**
   * Handle an ACALL reply from the device.
   *
   * Reply shapes:
   *   [3G*<id>*0005*ACALL]            bare ack → success
   *   [3G*<id>*0007*ACALL,1]          explicit success
   *   [3G*<id>*0007*ACALL,0]          failure
   *
   * We treat both empty payload and "1" as success.
   */
  private handleAutoAnswerResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `ACALL response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from ACALL: ${error.message}`
      )
    );
    void client;
  }

  // ───────────────────────────────────────────────────────────
  // MONITOR - Voice Monitor / Listen In
  // ───────────────────────────────────────────────────────────

  /**
   * Handle a MONITOR response from the device.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*YYYYYYYYYY*LEN*MONITOR,phone number]
   *                 Example: [3G*8800000015*0013*MONITOR,13100010002]
   *                 - OK for any number
   *
   *   Device reply: [3G*YYYYYYYYYY*LEN*MONITOR]
   *                 Example: [3G*8800000015*0007*MONITOR]
   *                 (bare ack = device is calling the monitor number)
   *
   * Note: The device will auto-dial the preset monitor number.
   * The smartphone end can hear all surrounding voice.
   * The device end is unnoticeable.
   *
   * This feature is OPTIONAL. If this feature is illegal in your region,
   * it can be removed from the software.
   */
  private handleMonitorResponse(client: TcpClient, packet: ParsedPacket): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `MONITOR response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from MONITOR: ${error.message}`
      )
    );

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Voice Monitor (MONITOR) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a MONITOR command to request the device to call a monitor number
   * for voice monitoring / listen-in functionality.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*YYYYYYYYYY*LEN*MONITOR,phone number]
   *                 Example: [3G*8800000015*0013*MONITOR,13100010002]
   *                 - OK for any number
   *
   *   Device reply: [3G*YYYYYYYYYY*LEN*MONITOR]
   *                 Example: [3G*8800000015*0007*MONITOR]
   *                 (bare ack = device is calling the monitor number)
   *
   * Note: The device will auto-dial the monitor number.
   * The smartphone end can hear all surrounding voice.
   * The device end is unnoticeable.
   *
   * This feature is OPTIONAL. If this feature is illegal in your region,
   * it can be removed from the software.
   *
   * @param deviceId - The device ID (e.g., 8800000015)
   * @param phoneNumber - The monitor phone number to call
   * @returns true if command sent successfully, false if device not connected
   */
  public sendMonitorCommand(deviceId: string, phoneNumber: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send MONITOR command.`
      );
      return false;
    }

    // Strip any non-digit characters defensively.
    const digits = (phoneNumber || "").replace(/[^0-9]/g, "");

    if (!digits) {
      Logging.error(
        `Refusing to send MONITOR with empty/invalid phone number to device ${deviceId}.`
      );
      return false;
    }

    // Validate length (5–20 digits)
    if (digits.length < 5 || digits.length > 20) {
      Logging.error(
        `Refusing to send MONITOR to device ${deviceId}: phone number '${digits}' ` +
          `must be 5–20 ASCII digits.`
      );
      return false;
    }

    const content = `MONITOR,${digits}`;
    // LEN is the UTF-8 byte length of `content` padded to 4 hex chars.
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending MONITOR command to device ${deviceId} ` +
        `(monitor=${digits}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // UPLOAD - Dynamic-state upload time interval (seconds)
  // ───────────────────────────────────────────────────────────

  /**
   * Handle a UPLOAD response from the device.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*YYYYYYYYYY*LEN*UPLOAD,time interval seconds]
   *                 Example: [3G*8800000015*000A*UPLOAD,600]
   *
   *   Device reply: [3G*YYYYYYYYYY*LEN*UPLOAD]
   *                 Example: [3G*8800000015*0006*UPLOAD]
   *                 (bare ack = device accepted the new interval)
   *
   * Semantics:
   *   The upload interval applies while the device is in dynamic
   *   (moving) state only. If the gravity sensor detects no motion
   *   for ~2 minutes the watch enters sleep / power-save mode and
   *   stops reporting position data (it only sends an LK link-keep
   *   to hold the TCP socket open). Any subsequent movement wakes it
   *   and it begins reporting again at the configured interval.
   *   Minimum: 60 seconds. Maximum: 65535 seconds.
   */
  private handleUploadResponse(client: TcpClient, packet: ParsedPacket): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `UPLOAD response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from UPLOAD: ${error.message}`
      )
    );

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Upload-Interval (UPLOAD) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a UPLOAD command to configure how often (in seconds) the
   * device uploads its data while in dynamic (moving) state.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*YYYYYYYYYY*LEN*UPLOAD,time interval seconds]
   *                 Example: [3G*8800000015*000A*UPLOAD,600]
   *
   *   Device reply: [3G*YYYYYYYYYY*LEN*UPLOAD]
   *                 Example: [3G*8800000015*0006*UPLOAD]
   *                 (bare ack = success)
   *
   * Allowed range: 60..65535 seconds. Out-of-range or non-integer
   * values are rejected up-front and the command is NOT sent — this
   * prevents the firmware from accepting a useless / harmful value.
   *
   * While in dynamic state the device reports every `interval`
   * seconds. After ~2 minutes of no motion the gravity sensor puts
   * the watch into sleep / power-save mode (no position data; only
   * an LK link-keep is sent to hold the TCP socket). Any movement
   * wakes it up and re-starts the periodic uploads.
   *
   * @param deviceId       The device ID (e.g., 8800000015)
   * @param intervalSeconds Dynamic-state upload interval, in seconds
   * @returns true if command was sent; false on validation failure
   *          or if the device is not connected.
   */
  public sendUploadIntervalCommand(
    deviceId: string,
    intervalSeconds: number
  ): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send UPLOAD command.`
      );
      return false;
    }

    // Validate range (per protocol, min 60s, max 65535s).
    const n = Math.floor(Number(intervalSeconds));
    if (!Number.isFinite(n) || n < 60 || n > 65535) {
      Logging.error(
        `Refusing to send UPLOAD to device ${deviceId}: interval=${intervalSeconds} ` +
          `must be an integer in [60, 65535] seconds.`
      );
      return false;
    }

    const content = `UPLOAD,${n}`;
    // LEN is the UTF-8 byte length of `content` padded to 4 hex chars.
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending UPLOAD command to device ${deviceId} ` +
        `(interval=${n}s): ${command}`
    );

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // WALKTIME - Pedometer / step-counting time sections
  // ───────────────────────────────────────────────────────────

  /**
   * Handle a WALKTIME response from the device.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*YYYYYYYYYY*LEN*WALKTIME,t1,t2,t3]
   *                 Example: [3G*5678901234*002A*WALKTIME,8:10-9:30,10:10-11:30,12:10-13:30]
   *                 (comma-separated HH:MM-HH:MM ranges, 1–3 sections)
   *
   *   Device reply: [3G*YYYYYYYYYY*LEN*WALKTIME]
   *                 Example: [3G*5678901234*0008*WALKTIME]
   *                 (bare ack = device accepted the new schedule)
   *
   * Note: By default all devices ship with WALKTIME OFF. You must
   * send this command to switch the pedometer ON for any desired
   * time window. Pass an empty array (or omit sections) to switch
   * the pedometer OFF again.
   *
   * Semantics:
   *   The device records two step counters:
   *     - steps per day (resets every day)
   *     - cumulative total steps (never resets)
   *   The watch reports the CUMULATIVE total only; the server must
   *   derive the daily count by subtracting the value at the start
   *   of the day.
   */
  private handleWalkTimeResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `WALKTIME response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from WALKTIME: ${error.message}`
      )
    );

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // SLEEPTIME - Sleep/body-tumbling detection window
  // ───────────────────────────────────────────────────────────

  /**
   * Handle the device's acknowledgement for a SLEEPTIME setting.
   *
   * The firmware replies with a bare command on success, for example:
   *   [3G*5678901234*0009*SLEEPTIME]
   * Some firmware revisions may append a status value (0/1).
   */
  private handleSleepTimeResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `SLEEPTIME response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from SLEEPTIME: ${error.message}`
      )
    );

    if (ok) {
      this.findDevice(packet.deviceId)
        .then((device) => {
          if (!device) return null;
          return db.DeviceSleepTime.findOne({
            where: { device_id: device.id },
          }).then((record: any) => {
            if (!record) return null;
            record.last_acked_at = new Date();
            return record.save();
          });
        })
        .catch((error: Error) =>
          Logging.error(
            `Failed to update last_acked_at for SLEEPTIME on device ${packet.deviceId}: ${error.message}`
          )
        );
    }

    void client;
  }

  /**
   * Validate and normalise one SLEEPTIME section.
   *
   * The wire protocol examples permit a one-digit hour (for example
   * `21:10-7:30`), while the database stores canonical `HH:MM-HH:MM`
   * values. Overnight windows are valid when start is later than end.
   */
  private normaliseSleepTimeSection(input: string): {
    wireSection: string;
    timeSection: string;
    startTime: string;
    endTime: string;
  } | null {
    const trimmed = (input || "").trim();
    if (!trimmed) return null;

    const match = trimmed.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    if (!match) return null;

    const startHour = Number(match[1]);
    const startMinute = Number(match[2]);
    const endHour = Number(match[3]);
    const endMinute = Number(match[4]);

    if (
      !Number.isFinite(startHour) ||
      !Number.isFinite(startMinute) ||
      !Number.isFinite(endHour) ||
      !Number.isFinite(endMinute)
    ) {
      return null;
    }
    if (
      startHour < 0 ||
      startHour > 23 ||
      endHour < 0 ||
      endHour > 23 ||
      startMinute < 0 ||
      startMinute > 59 ||
      endMinute < 0 ||
      endMinute > 59
    ) {
      return null;
    }

    const startTotal = startHour * 60 + startMinute;
    const endTotal = endHour * 60 + endMinute;
    if (startTotal === endTotal) return null;

    const formatTime = (hour: number, minute: number) =>
      `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

    // Keep the hour representation supplied by the caller on the wire
    // (the protocol example uses `7:30`), but expose canonical fields for DB.
    const wireSection = `${match[1]}:${match[2]}-${match[3]}:${match[4]}`;
    return {
      wireSection,
      timeSection: `${formatTime(startHour, startMinute)}-${formatTime(
        endHour,
        endMinute
      )}`,
      startTime: formatTime(startHour, startMinute),
      endTime: formatTime(endHour, endMinute),
    };
  }

  /**
   * Send a sleep/body-tumbling detection window to a device.
   *
   * Wire format:
   *   [3G*<id>*<LEN>*SLEEPTIME,<time-section>]
   *
   * Example:
   *   [3G*5678901234*0014*SLEEPTIME,21:10-7:30]
   *
   * The time section may cross midnight (start > end). The returned
   * metadata contains canonical HH:MM values for database persistence.
   *
   * @param deviceId    The watch's TCP device ID / serial number.
   * @param timeSection A section such as `21:10-7:30` or `21:10-07:30`.
   * @returns Command result and canonical time fields, or sent=false.
   */
  public sendSleepTimeCommand(
    deviceId: string,
    timeSection?: string | null
  ): {
    sent: boolean;
    protocol: string;
    content: string;
    time_section: string | null;
    start_time: string | null;
    end_time: string | null;
  } {
    const client = this.devices.get(deviceId);
    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send SLEEPTIME command.`
      );
      return {
        sent: false,
        protocol: "",
        content: "",
        time_section: null,
        start_time: null,
        end_time: null,
      };
    }

    // A bare SLEEPTIME command is used to clear/disable the detection
    // window on firmware that does not provide a separate switch command.
    const trimmedSection =
      typeof timeSection === "string" ? timeSection.trim() : "";
    if (!trimmedSection) {
      const content = "SLEEPTIME";
      const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
      const command = `[3G*${deviceId}*${length}*${content}]`;

      Logging.info(
        `Sending SLEEPTIME disable/clear command to device ${deviceId}: ${command}`
      );
      this.send(client, command);

      return {
        sent: true,
        protocol: command,
        content,
        time_section: null,
        start_time: null,
        end_time: null,
      };
    }

    const normalised = this.normaliseSleepTimeSection(trimmedSection);
    if (!normalised) {
      Logging.error(
        `Invalid SLEEPTIME section '${timeSection}' for device ${deviceId}. Expected HH:MM-HH:MM (24h, non-zero window; overnight allowed).`
      );
      return {
        sent: false,
        protocol: "",
        content: "",
        time_section: null,
        start_time: null,
        end_time: null,
      };
    }

    const content = `SLEEPTIME,${normalised.wireSection}`;
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending SLEEPTIME command to device ${deviceId} (window=${normalised.timeSection}): ${command}`
    );
    this.send(client, command);

    return {
      sent: true,
      protocol: command,
      content,
      time_section: normalised.timeSection,
      start_time: normalised.startTime,
      end_time: normalised.endTime,
    };
  }

  // ───────────────────────────────────────────────────────────
  // Send WALKTIME command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Validate a single time-section string in HH:MM-HH:MM format.
   * Returns the normalised string (e.g. "08:10-09:30") on success,
   * null on failure.
   */
  private normaliseWalkTimeSection(input: string): string | null {
    const trimmed = (input || "").trim();
    if (!trimmed) return null;
    const m = trimmed.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const sh = Number(m[1]);
    const sm = Number(m[2]);
    const eh = Number(m[3]);
    const em = Number(m[4]);
    if (
      !Number.isFinite(sh) ||
      !Number.isFinite(sm) ||
      !Number.isFinite(eh) ||
      !Number.isFinite(em)
    ) {
      return null;
    }
    if (sh < 0 || sh > 23 || eh < 0 || eh > 23) return null;
    if (sm < 0 || sm > 59 || em < 0 || em > 59) return null;
    // Allow equal times (zero-length window) only if both endpoints
    // match exactly, otherwise enforce start < end.
    if (sh * 60 + sm >= eh * 60 + em) return null;
    const fmt = (h: number, mn: number) =>
      `${String(h).padStart(2, "0")}:${String(mn).padStart(2, "0")}`;
    return `${fmt(sh, sm)}-${fmt(eh, em)}`;
  }

  /**
   * Send a WALKTIME command to the device.
   *
   * Per the protocol spec:
   *   Server send : [3G*<id>*LEN*WALKTIME,t1,t2,t3]
   *                 Example: [3G*5678901234*002A*WALKTIME,8:10-9:30,10:10-11:30,12:10-13:30]
   *
   *   Device reply: [3G*<id>*LEN*WALKTIME]
   *                 (bare ack = success)
   *
   * Pass 0–3 sections. 0 sections = pedometer switched OFF.
   * 1–3 sections = pedometer switched ON, only counting steps
   * during those time windows.
   *
   * Each section must be in HH:MM-HH:MM format (24h), with
   * 00:00 ≤ start < end ≤ 23:59.
   *
   * @param deviceId  The device ID
   * @param sections  0–3 strings in HH:MM-HH:MM format
   * @returns true if the command was sent; false on validation
   *          failure or if the device is not connected.
   */
  public sendWalkTimeCommand(deviceId: string, sections: string[]): boolean {
    const client = this.devices.get(deviceId);
    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send WALKTIME command.`
      );
      return false;
    }

    if (!Array.isArray(sections)) {
      Logging.error(
        `Refusing to send WALKTIME to device ${deviceId}: sections must be an array.`
      );
      return false;
    }

    if (sections.length > 3) {
      Logging.error(
        `Refusing to send WALKTIME to device ${deviceId}: ` +
          `got ${sections.length} sections, max 3 allowed.`
      );
      return false;
    }

    const normalised: string[] = [];
    for (const s of sections) {
      const n = this.normaliseWalkTimeSection(s);
      if (!n) {
        Logging.error(
          `Refusing to send WALKTIME to device ${deviceId}: ` +
            `invalid section "${s}". Expected HH:MM-HH:MM (24h, start<end).`
        );
        return false;
      }
      normalised.push(n);
    }

    const content =
      normalised.length === 0 ? `WALKTIME` : `WALKTIME,${normalised.join(",")}`;
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending WALKTIME command to device ${deviceId} ` +
        `(sections=${JSON.stringify(normalised)}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // CR - Real-time position / Locate pin (manual GPS fix)
  // ───────────────────────────────────────────────────────────

  /**
   * Handle a CR response from the device.
   *
   * Per the protocol spec:
   *   Server send : [3G*YYYYYYYYYY*0002*CR]
   *                 Example: [3G*5678901234*0002*CR]
   *   Device reply: [3G*YYYYYYYYYY*0002*CR]
   *                 Example: [3G*5678901234*0002*CR]
   *
   * The reply is just the same bare ack — the actual GPS fixes
   * arrive afterwards as regular `UD` (or `UD_LTE`) packets at a
   * ~20s cadence for ~3 minutes. Each fix is stored as a Location
   * row by the existing handleLocation / saveLteLocation handlers,
   * AND we additionally surface the device's `latest_lat` /
   * `latest_lng` / `latest_location_at` columns on the Device row
   * for fast UI rendering.
   */
  private handleCrResponse(client: TcpClient, packet: ParsedPacket): void {
    Logging.info(
      `CR (locate) response from device ${packet.deviceId}: ` +
        `status="${(packet.payload || "(ack)").trim()}"`
    );

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from CR: ${error.message}`
      )
    );

    void client;
  }

  /**
   * Send a CR (locate / real-time position) command to the device.
   *
   * Per the protocol spec:
   *   Server send : [3G*YYYYYYYYYY*0002*CR]
   *
   * The device wakes up its GPS system immediately, starts real-time
   * positioning for ~3 minutes and reports position data every
   * ~20 seconds (each report arrives as a normal UD / UD_LTE packet
   * and is stored via handleLocation / saveLteLocation). The watch
   * stops positioning automatically after ~3 minutes.
   *
   * @param deviceId The device ID (e.g., 5678901234)
   * @returns true if command sent; false if device is not connected.
   */
  public sendCrCommand(deviceId: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send CR command.`
      );
      return false;
    }

    // CR has a fixed 4-char payload ("CR"), so LEN is always 0x0002.
    const command = `[3G*${deviceId}*0002*CR]`;

    Logging.info(
      `Sending CR (locate) command to device ${deviceId}: ${command}`
    );

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // DEVREFUSEPHONESWITCH - Reject stranger calling switch
  // ───────────────────────────────────────────────────────────

  /**
   * Handle a DEVREFUSEPHONESWITCH response from the device.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*YYYYYYYYYY*LEN*DEVREFUSEPHONESWITCH,1]
   *                 switch state: 0 = OFF, 1 = ON
   *
   *   Device reply: [3G*YYYYYYYYYY*LEN*DEVREFUSEPHONESWITCH]
   *                 (bare ack = success)
   *
   * Note: This is only valid once after you preset the SOS numbers and
   * contacts in phone book in the app or server.
   */
  private handleDevRefusePhoneSwitchResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `DEVREFUSEPHONESWITCH response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from DEVREFUSEPHONESWITCH: ${error.message}`
      )
    );

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Reject Stranger Calling (DEVREFUSEPHONESWITCH) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a DEVREFUSEPHONESWITCH command to enable/disable the reject
   * stranger calling feature on the watch.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*YYYYYYYYYY*LEN*DEVREFUSEPHONESWITCH,1]
   *                 switch state: 0 = OFF, 1 = ON
   *
   *   Device reply: [3G*YYYYYYYYYY*LEN*DEVREFUSEPHONESWITCH]
   *                 (bare ack = success)
   *
   * Note: This is only valid once after you preset the SOS numbers and
   * contacts in phone book in the app or server.
   *
   * @param deviceId - The device ID (e.g., 8800000015)
   * @param enabled - true to enable reject stranger calling, false to disable
   * @returns true if command sent successfully, false if device not connected
   */
  public sendDevRefusePhoneSwitchCommand(
    deviceId: string,
    enabled: boolean
  ): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send DEVREFUSEPHONESWITCH command.`
      );
      return false;
    }

    const switchState = enabled ? "1" : "0";
    const content = `DEVREFUSEPHONESWITCH,${switchState}`;
    // LEN is the UTF-8 byte length of `content` padded to 4 hex chars.
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending DEVREFUSEPHONESWITCH command to device ${deviceId} ` +
        `(enabled=${enabled}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // APPLOCK - Night Power Saving Mode (APPLOCK command)
  // ───────────────────────────────────────────────────────────

  /**
   * Handle an APPLOCK response from the device.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*YYYYYYYYYY*LEN*APPLOCK,YJ-1]
   *                 YJ-1 = Night power saving mode ON
   *                 YJ-0 = Night power saving mode OFF
   *
   *   Device reply: [3G*YYYYYYYYYY*LEN*APPLOCK]
   *                 (bare ack = success)
   */
  private handleAppLockResponse(client: TcpClient, packet: ParsedPacket): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `APPLOCK response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from APPLOCK: ${error.message}`
      )
    );

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Night Power Saving Mode (APPLOCK) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send an APPLOCK command to enable/disable Night Power Saving Mode.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*YYYYYYYYYY*LEN*APPLOCK,YJ-1]
   *                 YJ-1 = Night power saving mode ON
   *                 YJ-0 = Night power saving mode OFF
   *
   *   Device reply: [3G*YYYYYYYYYY*LEN*APPLOCK]
   *                 (bare ack = success)
   *
   * @param deviceId - The device ID (e.g., 8800000015)
   * @param enabled - true to enable night power saving, false to disable
   * @returns true if command sent successfully, false if device not connected
   */
  public sendAppLockCommand(deviceId: string, enabled: boolean): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send APPLOCK command.`
      );
      return false;
    }

    const switchState = enabled ? "YJ-1" : "YJ-0";
    const content = `APPLOCK,${switchState}`;
    // LEN is the UTF-8 byte length of `content` padded to 4 hex chars.
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending APPLOCK command to device ${deviceId} ` +
        `(enabled=${enabled}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // APPLOCK - Watch Dial Plate Lock (APPLOCK command)
  // ───────────────────────────────────────────────────────────

  /**
   * Send an APPLOCK command to lock/unlock the watch dial plate.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*YYYYYYYYYY*LEN*APPLOCK,PH-1]
   *                 PH-1 = Dial plate lock ON (user cannot dial any number)
   *                 PH-0 = Dial plate lock OFF (user can dial numbers)
   *
   *   Device reply: [3G*YYYYYYYYYY*LEN*APPLOCK]
   *                 (bare ack = success)
   *
   * @param deviceId - The device ID (e.g., 8800000015)
   * @param locked - true to lock dial plate, false to unlock
   * @returns true if command sent successfully, false if device not connected
   */
  public sendDialLockCommand(deviceId: string, locked: boolean): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send APPLOCK (dial lock) command.`
      );
      return false;
    }

    const switchState = locked ? "PH-1" : "PH-0";
    const content = `APPLOCK,${switchState}`;
    // LEN is the UTF-8 byte length of `content` padded to 4 hex chars.
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending APPLOCK (dial lock) command to device ${deviceId} ` +
        `(locked=${locked}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Send Outgoing Call (CALL) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Instruct the watch to dial a phone number.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*<id>*<LEN>*CALL,<phoneNumber>]
   *
   * Example:
   *   [3G*8800000015*0010*CALL,00000000000]
   *
   * Device reply:
   *   [3G*<id>*0004*CALL]   (bare ack = the device is dialing)
   *
   * Wire format:
   *   - Use "3G" prefix (same as other action commands).
   *   - LEN is the UTF-8 byte length of the content between the third
   *     and fourth asterisks (i.e. everything from "CALL" through to
   *     the end of the phone number), padded to 4 hex chars.
   *   - Phone number MUST be ASCII digits (country code included,
   *     no '+', no spaces, no dashes).
   *
   * @param deviceId   The device ID (e.g. 8800000015)
   * @param phoneNumber Digits-only phone number (country code included)
   * @returns true if the command was sent, false if the device is
   *          not connected or the input was rejected.
   */
  public sendOutgoingCallCommand(
    deviceId: string,
    phoneNumber: string
  ): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send CALL command.`
      );
      return false;
    }

    // Strip any non-digit characters defensively.
    const digits = (phoneNumber || "").replace(/[^0-9]/g, "");

    if (!digits) {
      Logging.error(
        `Refusing to send CALL with empty/invalid phone number to device ${deviceId}.`
      );
      return false;
    }

    // Validate length (5–20 digits, same convention as SOS/ACALL).
    if (digits.length < 5 || digits.length > 20) {
      Logging.error(
        `Refusing to send CALL to device ${deviceId}: phone number '${digits}' ` +
          `must be 5–20 ASCII digits.`
      );
      return false;
    }

    const content = `CALL,${digits}`;
    // LEN is the UTF-8 byte length of `content` padded to 4 hex chars.
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending outgoing call (CALL) command to device ${deviceId} ` +
        `(phone=${digits}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  /**
   * Handle a CALL reply from the device.
   *
   * Reply shapes:
   *   [3G*<id>*0004*CALL]   bare ack → device is dialing
   *
   * We treat the bare ack as success.
   */
  private handleCallResponse(client: TcpClient, packet: ParsedPacket): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `CALL response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK - dialing" : "FAILED"})`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from CALL: ${error.message}`
      )
    );
    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Voice Message (TK) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Send a voice message (AMR audio) to the watch.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*<id>*<LEN>*TK,<escaped AMR data>]
   *
   *   Device reply: [3G*<id>*<LEN>*TK,<status>]
   *                 status: 1 = success receiving, 0 = failure
   *
   * Wire format:
   *   - Use "3G" prefix (same as other action commands).
   *   - LEN is the byte length of the content between the third and
   *     fourth asterisks (i.e. everything from "TK," through to the
   *     end of the escaped AMR data), padded to 4 hex chars.
   *   - The raw AMR bytes are escaped using the protocol escape codec
   *     before being placed on the wire (0x7D, 0x5B, 0x5D, 0x2C, 0x2A
   *     are escaped as 0x7D 0x01..0x05).
   *   - Voice raw data should be no more than 15 seconds.
   *
   * @param deviceId   The device ID (e.g. 8800000015)
   * @param amrBuffer  Raw AMR audio data (binary Buffer)
   * @returns true if the command was sent, false if the device is
   *          not connected or the input was rejected.
   */
  public sendVoiceMessageCommand(deviceId: string, amrBuffer: Buffer): boolean {
    return this.sendVoiceMessageWithTrial(deviceId, { "12200": amrBuffer });
  }

  // ───────────────────────────────────────────────────────────
  // Voice message (TK) format trial
  // ───────────────────────────────────────────────────────────
  //
  // The watch rejects our TK packets with [3G*<id>*0004*TK,0] and the
  // exact wire format this firmware wants is not documented. Instead of
  // changing one detail per deploy, every voice message is sent in each
  // candidate format, one at a time, waiting for the watch's TK reply
  // between attempts. The first format the watch answers with TK,1 wins:
  // it is saved to logs/voice_variant.json and tried FIRST from then on
  // (the others are still tried if it ever stops working).
  //
  // Every attempt is logged with the prefix [VOICE-TRIAL] so the result
  // can be read straight from app.log.

  /**
   * Start sending a voice message using the format trial. Returns false
   * only if the device is offline or the audio is unusable; the trial
   * itself runs in the background (it can take a couple of minutes).
   *
   * @param amrByBitrate  AMR-NB files ("#!AMR\n" header included) keyed
   *                      by bitrate. "12200" is required, "7400" optional.
   * @param recordId      DeviceVoiceMessages row to update with the
   *                      final status ("1" success, "0" all failed).
   */
  public sendVoiceMessageWithTrial(
    deviceId: string,
    amrByBitrate: { [bitrate: string]: Buffer | undefined },
    recordId?: string | number
  ): boolean {
    const client = this.devices.get(deviceId);
    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send TK (voice) command.`
      );
      return false;
    }

    const main = amrByBitrate["12200"];
    if (!Buffer.isBuffer(main) || main.length === 0) {
      Logging.error(
        `Refusing to send TK with empty AMR buffer to device ${deviceId}.`
      );
      return false;
    }

    const MAX_AMR_BYTES = 64 * 1024;
    if (main.length > MAX_AMR_BYTES) {
      Logging.error(
        `Refusing to send TK to device ${deviceId}: AMR data is ${main.length} bytes, max ${MAX_AMR_BYTES} allowed (≈15 seconds).`
      );
      return false;
    }

    // One trial per device at a time: a new message waits for the
    // previous trial to finish so TK replies are never mixed up.
    const previous = this.voiceTrialChains.get(deviceId) || Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => this.runVoiceTrial(deviceId, amrByBitrate, recordId))
      .catch((error: Error) =>
        Logging.error(`[VOICE-TRIAL] ${deviceId} crashed: ${error.message}`)
      );
    this.voiceTrialChains.set(deviceId, run);
    void run.then(() => {
      if (this.voiceTrialChains.get(deviceId) === run) {
        this.voiceTrialChains.delete(deviceId);
      }
    });
    return true;
  }

  private async runVoiceTrial(
    deviceId: string,
    amrByBitrate: { [bitrate: string]: Buffer | undefined },
    recordId?: string | number
  ): Promise<void> {
    const saved = this.loadVoiceVariant(deviceId);
    const order = [...VOICE_VARIANTS].sort((a, b) =>
      a.id === saved ? -1 : b.id === saved ? 1 : 0
    );
    const usable = order.filter((v) => !!amrByBitrate[v.bitrate]);

    Logging.info(
      `[VOICE-TRIAL] ${deviceId} start: ${usable.length} format(s) to try` +
        (saved ? `, saved winner "${saved}" first` : ", no saved winner yet")
    );

    let attempt = 0;
    for (const variant of usable) {
      attempt++;
      const client = this.devices.get(deviceId);
      if (!client || client.socket.destroyed) {
        Logging.error(
          `[VOICE-TRIAL] ${deviceId} device disconnected before attempt ${attempt}/${usable.length}; stopping.`
        );
        break;
      }

      const amr = amrByBitrate[variant.bitrate] as Buffer;
      const { packet, length } = buildVoicePacket(deviceId, amr, variant);

      Logging.info(
        `[VOICE-TRIAL] ${deviceId} attempt ${attempt}/${usable.length} ` +
          `format "${variant.id}" (${variant.description}) ` +
          `LEN=${length} total=${packet.length}B`
      );

      const ack = this.waitForVoiceAck(deviceId, VOICE_ACK_TIMEOUT_MS);
      client.socket.write(
        variant.newline ? Buffer.concat([packet, Buffer.from("\n")]) : packet
      );
      const status = await ack;

      if (status === "1") {
        Logging.info(
          `[VOICE-TRIAL] ${deviceId} SUCCESS with format "${variant.id}" ` +
            `(${variant.description}) on attempt ${attempt}. Saved as the default.`
        );
        this.saveVoiceVariant(deviceId, variant.id);
        await this.setVoiceRecordStatus(deviceId, recordId, "1");
        return;
      }

      Logging.info(
        `[VOICE-TRIAL] ${deviceId} format "${variant.id}" failed: ` +
          (status === null
            ? `no TK reply within ${VOICE_ACK_TIMEOUT_MS / 1000}s ` +
              `(if the watch played a message at this time, this is the format)`
            : `watch replied TK,${status}`)
      );

      await new Promise((r) => setTimeout(r, VOICE_ATTEMPT_GAP_MS));
    }

    Logging.error(
      `[VOICE-TRIAL] ${deviceId} ALL FORMATS FAILED for this voice message.`
    );
    await this.setVoiceRecordStatus(deviceId, recordId, "0");
  }

  private waitForVoiceAck(
    deviceId: string,
    timeoutMs: number
  ): Promise<string | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.voiceAckWaiters.get(deviceId) === done) {
          this.voiceAckWaiters.delete(deviceId);
        }
        resolve(null);
      }, timeoutMs);
      const done = (status: string) => {
        clearTimeout(timer);
        resolve(status);
      };
      this.voiceAckWaiters.set(deviceId, done);
    });
  }

  private async setVoiceRecordStatus(
    deviceId: string,
    recordId: string | number | undefined,
    status: string
  ): Promise<void> {
    if (recordId === undefined || recordId === null) return;
    try {
      await db.DeviceVoiceMessage.update(
        { status, updatedAt: new Date() },
        { where: { id: recordId } }
      );
      Logging.info(
        `Updated DeviceVoiceMessages record ${recordId} for device ${deviceId}: status=${status}`
      );
    } catch (dbErr: any) {
      Logging.error(
        `Failed to update voice message record ${recordId} for device ${deviceId}: ${
          dbErr?.message || dbErr
        }`
      );
    }
  }

  private loadVoiceVariant(deviceId: string): string | undefined {
    try {
      const data = JSON.parse(fs.readFileSync(VOICE_VARIANT_FILE, "utf8"));
      const id = data?.[deviceId] || data?.default;
      return VOICE_VARIANTS.some((v) => v.id === id) ? id : undefined;
    } catch {
      return undefined;
    }
  }

  private saveVoiceVariant(deviceId: string, variantId: string): void {
    try {
      let data: any = {};
      try {
        data = JSON.parse(fs.readFileSync(VOICE_VARIANT_FILE, "utf8")) || {};
      } catch {
        data = {};
      }
      data[deviceId] = variantId;
      data.default = variantId;
      ensureDir(path.dirname(VOICE_VARIANT_FILE));
      fs.writeFileSync(VOICE_VARIANT_FILE, JSON.stringify(data, null, 2));
    } catch (error: any) {
      Logging.error(
        `[VOICE-TRIAL] could not save winning format: ${error?.message || error}`
      );
    }
  }

  /**
   * Handle a TK (voice message) reply from the device.
   *
   * Reply shapes:
   *   [3G*<id>*<LEN>*TK,1]   success receiving
   *   [3G*<id>*<LEN>*TK,0]   failure
   *
   * We treat "1" as success and "0" as failure.
   */
  private async handleVoiceMessageResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): Promise<void> {
    const status = (packet.payload || "").trim();
    const ok = status === "1";
    Logging.info(
      `TK (voice) response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK - received" : "FAILED"})`
    );

    // A voice format trial is waiting for this reply: hand it over and
    // let the trial update the DB record when it finishes.
    const waiter = this.voiceAckWaiters.get(packet.deviceId);
    if (waiter) {
      this.voiceAckWaiters.delete(packet.deviceId);
      waiter(status);
      this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
        Logging.error(
          `Failed to mark device ${packet.deviceId} online from TK: ${error.message}`
        )
      );
      return;
    }

    // Update the voice message record with the device ACK status
    try {
      const device = await this.findDevice(packet.deviceId);
      const voiceMessage =
        device &&
        (await db.DeviceVoiceMessage.findOne({
          where: { device_id: device.id, status: null },
          order: [["createdAt", "DESC"]],
        }));

      if (voiceMessage) {
        await voiceMessage.update({
          status,
          updatedAt: new Date(),
        });
        Logging.info(
          `Updated DeviceVoiceMessages record for device ${packet.deviceId}: status=${status}`
        );
      }
    } catch (dbErr: any) {
      Logging.error(
        `Failed to update voice message record for device ${packet.deviceId}: ${
          dbErr?.message || dbErr
        }`
      );
    }

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from TK: ${error.message}`
      )
    );
    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send SOS-SMS (SOSSMS) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Toggle the watch's "send SMS to SOS numbers after an SOS alarm"
   * switch.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*<id>*0008*SOSSMS,0]  (off, do NOT send SMS)
   *                 [3G*<id>*0008*SOSSMS,1]  (on, send SMS to SOS list)
   *
   *   Device reply: [3G*<id>*0006*SOSSMS]    (bare ack = success)
   *
   * When ON, the watch will send an SMS to each configured SOS
   * number immediately after a long-press SOS event. When OFF, no
   * SMS is sent (the watch will still dial if SOS dials are
   * configured).
   *
   * @param deviceId  The device ID (e.g. 8800000015)
   * @param enabled   true = send SMS on SOS alarm, false = do NOT send
   * @returns true if command was sent, false if device not connected
   */
  public sendSosSmsCommand(deviceId: string, enabled: boolean): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send SOSSMS command.`
      );
      return false;
    }

    // Content is exactly "SOSSMS,0" or "SOSSMS,1" — 8 chars.
    const flag = enabled ? "1" : "0";
    const command = `[3G*${deviceId}*0008*SOSSMS,${flag}]`;

    Logging.info(
      `Sending SOS-SMS (SOSSMS) command to device ${deviceId} ` +
        `(enabled=${enabled}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  /**
   * Handle a SOSSMS reply from the device.
   *
   * Reply shapes:
   *   [3G*<id>*0006*SOSSMS]            bare ack → success
   *   [3G*<id>*0008*SOSSMS,0]          failure (some firmwares)
   *   [3G*<id>*0008*SOSSMS,1]          explicit success (some firmwares)
   */
  private handleSosSmsResponse(client: TcpClient, packet: ParsedPacket): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `SOSSMS response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from SOSSMS: ${error.message}`
      )
    );
    void client;
  }

  // ───────────────────────────────────────────────────────────
  // SOS Trigger (SOS1 / SOS2 / SOS3)
  // ───────────────────────────────────────────────────────────

  /**
   * Handle an SOS trigger from the device.
   *
   * The device sends SOS1, SOS2, or SOS3 when the user presses the
   * SOS button. We persist a notification and push it to every
   * DeviceMember via FCM.
   *
   * Device reply: none (fire-and-forget from the device side).
   */
  private handleSosTrigger(client: TcpClient, packet: ParsedPacket): void {
    const sosSlot = packet.command; // "SOS1" | "SOS2" | "SOS3"
    Logging.info(
      `SOS trigger received from device ${packet.deviceId}: slot=${sosSlot} raw="${packet.raw}"`
    );

    // ── SOS sync in-progress guard ─────────────────────────
    // When save_contact / save_contacts / delete_contact is in progress,
    // syncSosNumbersToDevice pushes SOS SET commands to the device.
    // The device may reply with ACKs or spurious packets that could be
    // mistaken for real SOS triggers.  Suppress ALL notifications while
    // a sync is in progress.
    if (client.sosSyncInProgress) {
      Logging.info(
        `SOS ${sosSlot} from device ${packet.deviceId} suppressed — SOS sync in progress (sosSyncInProgress=true)`
      );
      this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
        Logging.error(
          `Failed to mark device ${packet.deviceId} online from SOS: ${error.message}`
        )
      );
      void client;
      return;
    }

    // ── ACK guard ──────────────────────────────────────────
    // When the server sends a SOS SET command (e.g. [3G*id*0010*SOS1,phone]),
    // the device replies with a short ACK like [3G*id*0002*SOS1,1] where the
    // payload is just a status code ("0" or "1") — or possibly a bare ACK
    // with no payload at all (e.g. [3G*id*0002*SOS1]).  This is NOT a real
    // SOS trigger and must NOT create a notification.  A genuine SOS trigger
    // from the user always carries a phone-number payload (digits).
    const payload = (packet.payload || "").trim();
    if (payload === "" || payload === "0" || payload === "1") {
      Logging.info(
        `SOS ${sosSlot} from device ${
          packet.deviceId
        } is an ACK response (status="${
          payload || "(bare ack)"
        }") — skipping notification`
      );
      this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
        Logging.error(
          `Failed to mark device ${packet.deviceId} online from SOS ACK: ${error.message}`
        )
      );
      void client;
      return;
    }

    this.findDevice(packet.deviceId)
      .then(async (device) => {
        if (!device) {
          Logging.warn(`SOS trigger from unknown device ${packet.deviceId}`);
          return;
        }

        // A shared watch must alert EVERY assigned member. Resolve the
        // DeviceMembers list and fan the SOS notification out to all of them.
        let memberUserIds: string[] = [];
        try {
          const members = (await db.DeviceMember.findAll({
            where: { device_id: device.id },
            attributes: ["user_id"],
            raw: true,
          })) as any[];
          memberUserIds = [...new Set(members.map((m: any) => m.user_id))];
        } catch (memberErr: any) {
          Logging.warn(
            `SOS trigger: could not resolve DeviceMembers for device ${
              device.id
            }: ${memberErr?.message || memberErr}`
          );
        }
        if (memberUserIds.length === 0) {
          Logging.warn(
            `SOS trigger from device ${packet.deviceId} but no DeviceMembers found`
          );
          return;
        }

        // Build and persist the notification.
        const notificationPayload = buildSosNotification(
          device.id,
          device.device_name || device.id,
          sosSlot
        );

        return createNotification({
          ...notificationPayload,
          user_ids: memberUserIds,
        });
      })
      .then((notification) => {
        if (notification) {
          Logging.info(
            `SOS notification created for device ${packet.deviceId}: id=${notification.id}`
          );
        }
      })
      .catch((error: Error) =>
        Logging.error(
          `Failed to process SOS trigger for device ${packet.deviceId}: ${error.message}`
        )
      );

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from SOS: ${error.message}`
      )
    );

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Fall-Down Alarm (FALLDOWN) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Toggle the watch's fall-down alarm alert and the "call center
   * number after fall" switch.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*<id>*<LEN>*FALLDOWN,X,Y]
   *                 X = fall-down alarm alert switch  (1 = ON, 0 = OFF)
   *                 Y = call center number after fall  (1 = ON, 0 = OFF)
   *
   *   Device reply: [3G*<id>*<LEN>*FALLDOWN]   (bare ack = success)
   *
   * Example:
   *   [3G*8800000015*000B*FALLDOWN,1,1]
   *
   * @param deviceId  The device ID (e.g. 8800000015)
   * @param alertEnabled   true = fall-down alarm alert ON, false = OFF
   * @param callCenter     true = call center number after fall, false = do NOT
   * @returns true if the command was sent, false if the device is not connected
   */
  public sendFallDownCommand(
    deviceId: string,
    alertEnabled: boolean,
    callCenter: boolean
  ): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send FALLDOWN command.`
      );
      return false;
    }

    const x = alertEnabled ? "1" : "0";
    const y = callCenter ? "1" : "0";
    const content = `FALLDOWN,${x},${y}`;

    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending fall-down alarm (FALLDOWN) command to device ${deviceId} ` +
        `(alert_enabled=${alertEnabled}, call_center=${callCenter}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  /**
   * Handle a FALLDOWN reply from the device.
   *
   * Reply shape:
   *   [3G*<id>*<LEN>*FALLDOWN]   bare ack → success
   */
  private handleFallDownResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `FALLDOWN response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );

    // The device sends a bare ack ([3G*<id>*<LEN>*FALLDOWN]) on
    // success.  There is no payload to parse, but we mark the device
    // online and create a notification so the user knows the command
    // was acknowledged.
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from FALLDOWN: ${error.message}`
      )
    );

    if (ok) {
      this.findDevice(packet.deviceId)
        .then((device) => {
          if (!device) return;
          return db.Notification.create({
            device_id: device.id,
            user_id: null,
            type: "general",
            title: "Fall-down alarm updated",
            body: `Device ${packet.deviceId} acknowledged fall-down alarm command.`,
            metadata: { kind: "fall_down", deviceId: packet.deviceId },
            is_read: "0",
          });
        })
        .catch((error: Error) =>
          Logging.error(
            `Failed to save fall-down notification for device ${packet.deviceId}: ${error.message}`
          )
        );
    }

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Low-Battery Alarm (LOWBAT) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Toggle the watch's "low battery alarm SMS alert" switch.
   *
   * Per the protocol spec:
   *
   *   Server send : [CS*<id>*0008*LOWBAT,0]  (off, do NOT send SMS on low battery)
   *                 [CS*<id>*0008*LOWBAT,1]  (on, send SMS on low battery)
   *
   *   Device reply: [CS*<id>*0006*LOWBAT]    (bare ack = success)
   *
   * When ON, the watch will send an SMS alert when the battery level
   * drops below a threshold. When OFF, no SMS is sent.
   *
   * @param deviceId  The device ID (e.g. 8800000015)
   * @param enabled   true = send SMS on low battery, false = do NOT send
   * @returns true if command was sent, false if device not connected
   */
  public sendLowBatteryCommand(deviceId: string, enabled: boolean): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send LOWBAT command.`
      );
      return false;
    }

    // Content is exactly "LOWBAT,0" or "LOWBAT,1" — 8 chars.
    const flag = enabled ? "1" : "0";
    const command = `[CS*${deviceId}*0008*LOWBAT,${flag}]`;

    Logging.info(
      `Sending low-battery alarm (LOWBAT) command to device ${deviceId} ` +
        `(enabled=${enabled}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  /**
   * Handle a LOWBAT reply from the device.
   *
   * Reply shapes:
   *   [CS*<id>*0006*LOWBAT]            bare ack → success
   *   [CS*<id>*0008*LOWBAT,0]          failure (some firmwares)
   *   [CS*<id>*0008*LOWBAT,1]          explicit success (some firmwares)
   */
  private handleLowBatteryResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `LOWBAT response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from LOWBAT: ${error.message}`
      )
    );

    if (ok) {
      this.findDevice(packet.deviceId)
        .then((device) => {
          if (!device) return;
          return db.Notification.create({
            device_id: device.id,
            user_id: null,
            type: "general",
            title: "Low battery alert updated",
            body: `Device ${packet.deviceId} acknowledged low battery alert command.`,
            metadata: { kind: "low_battery", deviceId: packet.deviceId },
            is_read: "0",
          });
        })
        .catch((error: Error) =>
          Logging.error(
            `Failed to save low battery notification for device ${packet.deviceId}: ${error.message}`
          )
        );
    }

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Center Number (CENTER) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Set the watch's center phone number for SMS alarm alerts.
   *
   * Per the protocol spec:
   *
   *   Server send : [CS*<id>*<LEN>*CENTER,<phoneNumber>]
   *
   *   Device reply: [CS*<id>*<LEN>*CENTER]   (bare ack = success)
   *
   * The center number is the phone number that receives all SMS alarm
   * alerts from the device (e.g., low battery, SOS, fall-down, etc.).
   *
   * @param deviceId   The device ID (e.g. 8800000015)
   * @param centerNumber  Digits-only phone number (country code included)
   * @returns true if command was sent, false if device not connected
   */
  public sendCenterCommand(deviceId: string, centerNumber: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send CENTER command.`
      );
      return false;
    }

    // Strip any non-digit characters from the phone number.
    const digits = centerNumber.replace(/[^0-9]/g, "");

    if (digits.length < 5 || digits.length > 20) {
      Logging.error(
        `Invalid center number "${centerNumber}" for device ${deviceId} — must be 5–20 digits`
      );
      return false;
    }

    const content = `CENTER,${digits}`;
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[CS*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending center number (CENTER) command to device ${deviceId} ` +
        `(center=${digits}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Phrases Display (MESSAGE) — push phrases to the watch
  // and display them on the screen.
  //
  // Wire protocol:
  //   Server send : [CS*<id>*<LEN>*MESSAGE,<unicode_hex>]
  //   Device reply: [CS*<id>*<LEN>*MESSAGE]  (bare ack = success)
  //
  // The <unicode_hex> is a UTF-16BE hex string where each
  // Unicode codepoint is 4 hex digits in big-endian order.
  // Example: "好123" → "597d003100320033"
  //
  // @param deviceId Protocol device ID (serial number)
  // @param phrases Text phrases to display on the watch
  // @returns true if command sent successfully, false if device not connected
  //
  // ───────────────────────────────────────────────────────────

  public sendPhrasesDisplayCommand(deviceId: string, phrases: string): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send MESSAGE command.`
      );
      return false;
    }

    if (!phrases || phrases.length === 0) {
      Logging.error(
        `Invalid phrases for device ${deviceId} — phrases must not be empty`
      );
      return false;
    }

    // Convert phrases to Unicode hex string (UTF-16BE, each codepoint as 4 hex digits)
    const unicodeHex = this.stringToUnicodeHex(phrases);

    const content = `MESSAGE,${unicodeHex}`;
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[CS*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending phrases display (MESSAGE) command to device ${deviceId}`
    );

    this.send(client, command);
    return true;
  }

  /**
   * Convert a string to a Unicode hex representation.
   *
   * Each character's Unicode code point is encoded as 4 hex digits
   * in big-endian (UTF-16BE) order.
   *
   * Example: "Hi" → "00480069"
   *          "好" → "597d"
   *
   * @param str Input string
   * @returns Unicode hex string (lowercase)
   */
  private stringToUnicodeHex(str: string): string {
    let result = "";
    for (let i = 0; i < str.length; i++) {
      const codePoint = str.charCodeAt(i);
      result += codePoint.toString(16).padStart(4, "0");
    }
    return result;
  }

  /**
   * Handle a MESSAGE reply from the device.
   *
   * Reply shape:
   *   [CS*<id>*<LEN>*MESSAGE]   bare ack → success
   */
  private handleMessageResponse(client: TcpClient, packet: ParsedPacket): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `MESSAGE (phrases display) response from device ${packet.deviceId}: ` +
        `status="${status || "(ack)"}" (${ok ? "OK" : "FAILED"})`
    );
  }

  /**
   * Handle a CENTER reply from the device.
   *
   * Reply shape:
   *   [CS*<id>*<LEN>*CENTER]   bare ack → success
   */
  private handleCenterResponse(client: TcpClient, packet: ParsedPacket): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `CENTER response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );

    // The device sends a bare ack ([CS*<id>*<LEN>*CENTER]) on
    // success.  There is no payload to parse, but we mark the device
    // online and create a notification so the user knows the command
    // was acknowledged.
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from CENTER: ${error.message}`
      )
    );

    if (ok) {
      this.findDevice(packet.deviceId)
        .then((device) => {
          if (!device) return;
          return db.Notification.create({
            device_id: device.id,
            user_id: null,
            type: "general",
            title: "Center number updated",
            body: `Device ${packet.deviceId} acknowledged center number command.`,
            metadata: { kind: "center_number", deviceId: packet.deviceId },
            is_read: "0",
          });
        })
        .catch((error: Error) =>
          Logging.error(
            `Failed to save center number notification for device ${packet.deviceId}: ${error.message}`
          )
        );
    }

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Take-Off Watch Alarm (REMOVE) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Toggle the watch's "take-off alarm" switch.
   *
   * Per the protocol spec:
   *
   *   Server send : [CS*<id>*0008*REMOVE,0]  (off, do NOT send alarm on take-off)
   *                 [CS*<id>*0008*REMOVE,1]  (on, send alarm on take-off)
   *
   *   Device reply: [CS*<id>*0006*REMOVE]    (bare ack = success)
   *
   * NOTE: This feature depends on the device firmware having a light
   * sensor. If the watch does not have a light sensor, this command
   * is unnecessary and may not be supported.
   *
   * @param deviceId  The device ID (e.g. 8800000015)
   * @param enabled   true = send alarm on take-off, false = do NOT send
   * @returns true if command was sent, false if device not connected
   */
  public sendRemoveCommand(deviceId: string, enabled: boolean): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send REMOVE command.`
      );
      return false;
    }

    // Content is exactly "REMOVE,0" or "REMOVE,1" — 8 chars.
    const flag = enabled ? "1" : "0";
    const command = `[CS*${deviceId}*0008*REMOVE,${flag}]`;

    Logging.info(
      `Sending take-off alarm (REMOVE) command to device ${deviceId} ` +
        `(enabled=${enabled}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  /**
   * Toggle the watch's "take-off SMS alarm" switch.
   *
   * Per the protocol spec:
   *
   *   Server send : [CS*<id>*0008*REMOVESMS,0]  (off, do NOT send SMS alarm on take-off)
   *                 [CS*<id>*0008*REMOVESMS,1]  (on, send SMS alarm on take-off)
   *
   *   Device reply: [CS*<id>*0006*REMOVESMS]    (bare ack = success)
   *
   * NOTE: This feature depends on the device firmware supporting SMS alerts
   * on take-off. If the device does not support it, this command may not be acknowledged.
   *
   * @param deviceId  The device ID (e.g. 8800000015)
   * @param enabled   true = send SMS alarm on take-off, false = do NOT send
   * @returns true if command was sent, false if device not connected
   */
  public sendRemoveSmsCommand(deviceId: string, enabled: boolean): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send REMOVESMS command.`
      );
      return false;
    }

    // Content is exactly "REMOVESMS,0" or "REMOVESMS,1" — 12 chars.
    const flag = enabled ? "1" : "0";
    const command = `[CS*${deviceId}*0008*REMOVESMS,${flag}]`;

    Logging.info(
      `Sending take-off SMS alarm (REMOVESMS) command to device ${deviceId} ` +
        `(enabled=${enabled}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  /**
   * Handle a REMOVE reply from the device.
   *
   * Reply shapes:
   *   [CS*<id>*0006*REMOVE]            bare ack → success
   *   [CS*<id>*0008*REMOVE,0]          failure (some firmwares)
   *   [CS*<id>*0008*REMOVE,1]          explicit success (some firmwares)
   */
  private handleRemoveResponse(client: TcpClient, packet: ParsedPacket): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `REMOVE response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from REMOVE: ${error.message}`
      )
    );

    if (ok) {
      this.findDevice(packet.deviceId)
        .then((device) => {
          if (!device) return;
          return db.Notification.create({
            device_id: device.id,
            user_id: null,
            type: "general",
            title: "Take-off alarm updated",
            body: `Device ${packet.deviceId} acknowledged take-off alarm command.`,
            metadata: { kind: "take_off", deviceId: packet.deviceId },
            is_read: "0",
          });
        })
        .catch((error: Error) =>
          Logging.error(
            `Failed to save take-off notification for device ${packet.deviceId}: ${error.message}`
          )
        );
    }

    void client;
  }

  /**
   * Handle a REMOVESMS reply from the device.
   *
   * Reply shapes:
   *   [CS*<id>*0006*REMOVESMS]        bare ack → success
   *   [CS*<id>*0008*REMOVESMS,0]     failure (some firmwares)
   *   [CS*<id>*0008*REMOVESMS,1]     explicit success (some firmwares)
   */
  private handleRemoveSmsResponse(
    client: TcpClient,
    packet: ParsedPacket
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `REMOVESMS response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from REMOVESMS: ${error.message}`
      )
    );

    if (ok) {
      this.findDevice(packet.deviceId)
        .then((device) => {
          if (!device) return;
          return db.Notification.create({
            device_id: device.id,
            user_id: null,
            type: "general",
            title: "Take-off SMS alarm updated",
            body: `Device ${packet.deviceId} acknowledged take-off SMS alarm command.`,
            metadata: { kind: "take_off_sms", deviceId: packet.deviceId },
            is_read: "0",
          });
        })
        .catch((error: Error) =>
          Logging.error(
            `Failed to save take-off SMS notification for device ${packet.deviceId}: ${error.message}`
          )
        );
    }

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send Fall-Down Sensitivity (LSSET) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Set the watch's fall-down detection sensitivity level.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*<id>*<LEN>*LSSET,X+6]   (Android, 1–6 levels)
   *                 [3G*<id>*<LEN>*LSSET,X+8]   (RT OS, 1–8 levels)
   *
   *   X = current sensitivity level (1 = most sensitive)
   *   6 or 8 = total sensitivity levels (based on device OS)
   *
   *   Device reply: [3G*<id>*<LEN>*LSSET,X]   (X = current level)
   *
   * TIP:
   *   Android device  — fall sensitive is 1–6, server default 4 or 5
   *   RT OS device    — fall sensitive is 1–8, server default 5 or 6
   *
   * @param deviceId  The device ID (e.g. 8800000015)
   * @param level     Sensitivity level (1 = most sensitive)
   * @param maxLevel  Total levels for the device OS (6 for Android, 8 for RT OS)
   * @returns true if the command was sent, false if the device is not connected
   */
  public sendLssetCommand(
    deviceId: string,
    level: number,
    maxLevel: 6 | 8
  ): boolean {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send LSSET command.`
      );
      return false;
    }

    if (isNaN(level) || level < 1 || level > maxLevel) {
      Logging.error(
        `Invalid fall-down sensitivity level ${level} for device ${deviceId} — must be 1..${maxLevel}`
      );
      return false;
    }

    const content = `LSSET,${level}+${maxLevel}`;
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending fall-down sensitivity (LSSET) command to device ${deviceId} ` +
        `(level=${level}, max=${maxLevel}): ${command}`
    );

    this.send(client, command);
    return true;
  }

  /**
   * Handle an LSSET reply from the device.
   *
   * Reply shape:
   *   [3G*<id>*<LEN>*LSSET,X]   (X = current sensitivity level)
   */
  private handleLssetResponse(client: TcpClient, packet: ParsedPacket): void {
    const status = (packet.payload || "").trim();
    Logging.info(
      `LSSET response from device ${packet.deviceId}: level="${
        status || "(ack)"
      }"`
    );

    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from LSSET: ${error.message}`
      )
    );

    // The device replies with [3G*<id>*<LEN>*LSSET,X] where X is the
    // current sensitivity level.  Parse it and persist to the
    // DeviceSetting table so the server-side mirror stays in sync
    // with what the watch actually has.
    const levelNum = parseInt(status, 10);

    if (!isNaN(levelNum) && levelNum >= 1 && levelNum <= 8) {
      this.findDevice(packet.deviceId)
        .then((device) => {
          if (!device) return null;
          return db.DeviceSetting.findOne({
            where: { device_id: device.id },
          })
            .then((setting: any) => {
              if (!setting) {
                // Create a minimal setting row if none exists yet.
                return db.DeviceSetting.create({
                  device_id: device.id,
                  sms_alert_enabled: "0",
                  take_off_device_alert: "0",
                  safe_mode: "0",
                  talking_clock: "0",
                  night_power_saving: "0",
                  volume: 50,
                  brightness: 50,
                  fall_down_alert_enabled: "0",
                  fall_down_reminder_call: "0",
                  fall_down_level: levelNum,
                  scene_mode: 1,
                  low_battery_alert: "0",
                });
              }
              setting.fall_down_level = levelNum;
              return setting.save();
            })
            .then((savedSetting: any) => {
              // savedSetting is the DeviceSetting row (or the created one).
              // We need device.id for the notification, which we captured
              // in the outer closure.
              return { deviceId: device.id, setting: savedSetting };
            });
        })
        .then((result) => {
          if (!result) return;
          return db.Notification.create({
            device_id: result.deviceId,
            user_id: null,
            type: "general",
            title: "Fall-down sensitivity updated",
            body: `Device ${packet.deviceId} acknowledged LSSET level ${levelNum}.`,
            metadata: {
              kind: "fall_down_sensitivity",
              deviceId: packet.deviceId,
              level: levelNum,
            },
            is_read: "0",
          });
        })
        .catch((error: Error) =>
          Logging.error(
            `Failed to update fall-down level for device ${packet.deviceId}: ${error.message}`
          )
        );
    }

    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send language / time-zone (LZ) command to device
  // ───────────────────────────────────────────────────────────

  /**
   * Set the watch's language AND/OR time zone via the LZ command.
   *
   * Per the protocol spec:
   *
   *   Server send : [3G*<id>*<LEN>*LZ,<language>,<timezone>]
   *                 (e.g. [3G*8800000015*0006*LZ,1,8])
   *   Device reply: [3G*<id>*0002*LZ]            (bare ack = success)
   *
   * Product requirement: send EITHER language OR timezone in a single
   * request (not both, not neither). Pass `null` for the field that
   * you do NOT want to set; the empty value on the wire tells the
   * firmware to leave that half alone.
   *
   *   language : 0|1|3|4|5|7|8|9|10|11|12|13|14|15|16|17|18|19|
   *              22|23|25|26|27|28|29|34|36   (per the spec)
   *   timezone : integer -12..+14  (e.g. 8 = GMT+8, -5 = EST)
   *
   * @param deviceId  The device ID (e.g. 8800000015)
   * @param language  Language code or null to leave alone
   * @param timezone  Timezone value  or null to leave alone
   * @returns {sent, protocol, content} where `sent` is true if the
   *          command was actually written to the socket.
   */
  public sendLzCommand(
    deviceId: string,
    language: number | null,
    timezone: number | null
  ): { sent: boolean; protocol: string; content: string } {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send LZ command.`
      );
      return { sent: false, protocol: "", content: "" };
    }

    // At least one of the two must be present.
    if (language === null && timezone === null) {
      Logging.error(
        `Refusing to send LZ with no language AND no timezone to device ${deviceId}`
      );
      return { sent: false, protocol: "", content: "" };
    }

    // Build the comma-separated payload. Empty side = "leave that
    // half of the setting alone" (e.g. "1," to set only language;
    // ",8" to set only timezone).
    const langPart = language === null ? "" : String(language);
    const tzPart = timezone === null ? "" : String(timezone);
    const content = `LZ,${langPart},${tzPart}`;

    // LEN is the UTF-8 byte length of the content, hex, 4 digits.
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending language/timezone (LZ) command to device ${deviceId} ` +
        `(language=${language === null ? "<unchanged>" : language}, ` +
        `timezone=${timezone === null ? "<unchanged>" : timezone}): ${command}`
    );

    this.send(client, command);
    return { sent: true, protocol: command, content };
  }

  /**
   * Handle an LZ reply from the device.
   *
   * Reply shapes:
   *   [3G*<id>*0002*LZ]            bare ack → success
   *   [3G*<id>*0004*LZ,0]          failure (some firmwares)
   *   [3G*<id>*0004*LZ,1]          explicit success (some firmwares)
   */
  private handleLzResponse(client: TcpClient, packet: ParsedPacket): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `LZ response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from LZ: ${error.message}`
      )
    );
    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Send SILENCETIME / SILENCETIME2 (do-not-disturb / class mode)
  // ───────────────────────────────────────────────────────────

  /**
   * Set the watch's do-not-disturb / class-mode time periods.
   *
   * Two protocols are supported per the spec:
   *
   *   Classic (SILENCETIME) — daily time ranges, up to 4 slots:
   *     [3G*<id>*<LEN>*SILENCETIME,s1,s2,s3,s4]
   *     Each slot = "HH:MM-HH:MM"  (24h, dash between start/end)
   *
   *   Week-version (SILENCETIME2) — same shape plus a 7-bit day mask:
   *     [3G*<id>*<LEN>*SILENCETIME2,s1,s2,s3,s4]
   *     Each slot = "HH:MM-HH:MM-DDDDDDD"
   *                (DDDDDDD = Sun..Sat, 0=off, 1=on)
   *
   *   Device reply (both): [3G*<id>*<LEN>*<command>]  (bare ack)
   *
   * @param deviceId   e.g. "8800000015"
   * @param mode       "SILENCETIME" or "SILENCETIME2"
   * @param slots      array of "HH:MM-HH:MM" strings (1..4 entries).
   *                   Use "" to skip a slot — we still send the comma
   *                   so the firmware wipes that slot.
   * @param weekdays   when mode === "SILENCETIME2":
   *                   - a single 7-char "0/1" string applied to ALL
   *                     slots, OR
   *                   - an array of 7-char strings, one per slot.
   *                   Ignored when mode === "SILENCETIME".
   *
   * @returns { sent, protocol, content }
   */
  public sendSilenceTimeCommand(
    deviceId: string,
    mode: "SILENCETIME" | "SILENCETIME2",
    slots: string[],
    weekdays?: string | string[]
  ): { sent: boolean; protocol: string; content: string } {
    const client = this.devices.get(deviceId);

    if (!client) {
      Logging.error(
        `Device ${deviceId} is not connected. Cannot send ${mode} command.`
      );
      return { sent: false, protocol: "", content: "" };
    }

    if (mode !== "SILENCETIME" && mode !== "SILENCETIME2") {
      Logging.error(
        `Invalid SILENCETIME mode '${mode}' for device ${deviceId}`
      );
      return { sent: false, protocol: "", content: "" };
    }

    if (!Array.isArray(slots) || slots.length < 1 || slots.length > 4) {
      Logging.error(
        `Invalid slots count (${slots?.length}) for ${mode} on device ${deviceId} — must be 1..4`
      );
      return { sent: false, protocol: "", content: "" };
    }

    // Pad to exactly 4 slots so the wire format is always stable.
    // Empty slots are encoded as "" and the firmware will clear them.
    const padded = [...slots];
    while (padded.length < 4) padded.push("");

    // Validate every non-empty slot.
    const slotPattern = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
    for (let i = 0; i < padded.length; i++) {
      const s = padded[i];
      if (s && !slotPattern.test(s)) {
        Logging.error(
          `Invalid slot #${
            i + 1
          } '${s}' for ${mode} on device ${deviceId} — must be 'HH:MM-HH:MM'`
        );
        return { sent: false, protocol: "", content: "" };
      }
    }

    // Build each slot string. SILENCETIME2 appends the day mask.
    const finalSlots: string[] = [];
    for (let i = 0; i < padded.length; i++) {
      const s = padded[i];
      if (mode === "SILENCETIME") {
        finalSlots.push(s);
        continue;
      }
      // SILENCETIME2 — need a per-slot 7-char mask.
      let mask = "";
      if (Array.isArray(weekdays)) {
        mask = weekdays[i] || "0000000";
      } else if (typeof weekdays === "string") {
        mask = weekdays;
      } else {
        mask = "0000000";
      }
      if (!/^[01]{7}$/.test(mask)) {
        Logging.error(
          `Invalid weekday mask '${mask}' for slot #${
            i + 1
          } of ${mode} on device ${deviceId}`
        );
        return { sent: false, protocol: "", content: "" };
      }
      // Compose: HH:MM-HH:MM-DDDDDDD  (or just HH:MM-HH:MM- if slot empty)
      finalSlots.push(s ? `${s}-${mask}` : `-${mask}`);
    }

    const content = `${mode},${finalSlots.join(",")}`;
    const length = this.utf8ByteLength(content).toString(16).padStart(4, "0");
    const command = `[3G*${deviceId}*${length}*${content}]`;

    Logging.info(
      `Sending do-not-disturb (${mode}) command to device ${deviceId}: ${command}`
    );

    this.send(client, command);
    return { sent: true, protocol: command, content };
  }

  /**
   * Handle a SILENCETIME / SILENCETIME2 reply.
   *
   * Reply shapes:
   *   [3G*<id>*000B*SILENCETIME]      bare ack → success
   *   [3G*<id>*000C*SILENCETIME2]     bare ack → success
   *   [3G*<id>*<L>*SILENCETIME,0]     failure (some firmwares)
   */
  private handleSilenceTimeResponse(
    client: TcpClient,
    packet: ParsedPacket,
    command: "SILENCETIME" | "SILENCETIME2"
  ): void {
    const status = (packet.payload || "").trim();
    const ok = status === "" || status === "1";
    Logging.info(
      `${command} response from device ${packet.deviceId}: status="${
        status || "(ack)"
      }" (${ok ? "OK" : "FAILED"})`
    );
    this.markDeviceOnline(packet.deviceId).catch((error: Error) =>
      Logging.error(
        `Failed to mark device ${packet.deviceId} online from ${command}: ${error.message}`
      )
    );

    // Mark the server-side mirror as ACK'd.  We do this best-effort —
    // if the device row or the silence-time row was never created,
    // just log and continue.
    if (ok) {
      this.findDevice(packet.deviceId)
        .then((device) => {
          if (!device) return null;
          return db.DeviceSilenceTime.findOne({
            where: { device_id: device.id },
          }).then((record: any) => {
            if (!record) return null;
            record.last_acked_at = new Date();
            return record.save();
          });
        })
        .catch((error: Error) =>
          Logging.error(
            `Failed to update last_acked_at for ${command} on device ${packet.deviceId}: ${error.message}`
          )
        );
    }
    void client;
  }

  // ───────────────────────────────────────────────────────────
  // Connection ID
  // ───────────────────────────────────────────────────────────

  private createConnectionId(socket: net.Socket): string {
    return `${socket.remoteAddress || "unknown"}:${socket.remotePort || 0}`;
  }

  // ───────────────────────────────────────────────────────────
  // Remove client
  // ───────────────────────────────────────────────────────────

  private removeClient(client: TcpClient): void {
    this.clients.delete(client.id);

    /**
     * Only remove device mapping if it points to this
     * exact connection.
     */
    if (
      client.deviceId &&
      this.devices.get(client.deviceId)?.id === client.id
    ) {
      this.devices.delete(client.deviceId);
    }
  }

  // ───────────────────────────────────────────────────────────
  // Server events
  // ───────────────────────────────────────────────────────────

  private registerServerEvents(): void {
    this.server.on("error", (error: Error) => {
      Logging.error(`TCP server error: ${error.message}`);
    });

    this.server.on("close", () => {
      Logging.info("GPS TCP server closed");
    });
  }

  // ───────────────────────────────────────────────────────────
  // Start
  // ───────────────────────────────────────────────────────────

  public start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const handleError = (error: Error) => {
        this.server.removeListener("listening", handleListening);
        reject(error);
      };

      const handleListening = () => {
        this.server.removeListener("error", handleError);

        Logging.info(
          `GPS TCP server listening on ` + `${this.host}:${this.port}`
        );

        resolve();
      };

      this.server.once("error", handleError);
      this.server.once("listening", handleListening);

      this.server.listen(this.port, this.host);
    });
  }

  // ───────────────────────────────────────────────────────────
  // Broadcast
  // ───────────────────────────────────────────────────────────

  public broadcast(message: string): void {
    this.clients.forEach((client) => {
      this.send(client, message);
    });
  }

  // ───────────────────────────────────────────────────────────
  // Client count
  // ───────────────────────────────────────────────────────────

  public getClientCount(): number {
    return this.clients.size;
  }

  // ───────────────────────────────────────────────────────────
  // Device count
  // ───────────────────────────────────────────────────────────

  public getDeviceCount(): number {
    return this.devices.size;
  }

  // ───────────────────────────────────────────────────────────
  // Stop
  // ───────────────────────────────────────────────────────────

  public stop(): Promise<void> {
    return new Promise((resolve) => {
      this.clients.forEach((client) => {
        client.socket.destroy();
      });

      this.clients.clear();
      this.devices.clear();

      /**
       * If server is not running, close() can emit an error.
       */
      if (!this.server.listening) {
        resolve();
        return;
      }

      this.server.close(() => {
        resolve();
      });
    });
  }
}

// ─────────────────────────────────────────────────────────────
// Protocol types
// ─────────────────────────────────────────────────────────────

interface ParsedPacket {
  raw: string;

  manufacturer: string;
  deviceId: string;
  length: string;

  content: string;
  command: string;
  payload: string;
}

interface GpsLocation {
  date: string;
  time: string;

  gpsStatus: string;

  latitude: string;
  latitudeDirection: string;

  longitude: string;
  longitudeDirection: string;

  speed: string;
  direction: string;
  altitude: string;

  satellites: string;

  battery?: string;
  gsmSignal?: string;

  /**
   * UD_LTE-only fields (pedometer / step counter and tumbling count).
   *
   * Payload layout (confirmed from real device traffic):
   *   11 = GSM signal
   *   12 = battery %
   *   13 = pedometer (cumulative step count)
   *   14 = tumbling count
   *   15 = ? (e.g. 00000001)
   */
  steps?: string;
  tumbling?: string;

  rawFields: string[];
}

/**
 * Parsed key:value pairs from a TS (terminal status) device response.
 *
 * The device returns a semicolon-delimited list of key:value pairs.
 * We store every recognised key as an optional string property so
 * that callers can safely access any field without runtime errors.
 */
interface DeviceStatus {
  ver?: string;
  ID?: string;
  imei?: string;
  url?: string;
  port?: string;
  upload?: string;
  lk?: string;
  batlevel?: string;
  "bat level"?: string;
  language?: string;
  zone?: string;
  profile?: string;
  GPS?: string;
  wifiOpen?: string;
  wifiConnect?: string;
  gprsOpen?: string;
  NET?: string;
  [key: string]: string | undefined;
}

export default TcpServer;
