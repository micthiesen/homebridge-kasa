/**
 * Device discovery for authenticated HTTP TP-Link Kasa devices.
 *
 * Discovers devices on port 80 by attempting TPAP, KLAP, and AES handshakes,
 * then creates adapter instances compatible with the existing HomeKit
 * device layer.
 */

import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as net from "node:net";
import { tryCatch, withTimeout } from "@micthiesen/mitools/async";

import { AesTransport } from "./AesTransport.js";
import { httpPost } from "./http.js";
import { KlapBulb } from "./KlapBulb.js";
import { KlapPlug } from "./KlapPlug.js";
import { KlapTransport } from "./KlapTransport.js";
import { registerChildOutlets } from "./multiOutlet.js";
import { IotProtocol, isSmartDevice, SmartProtocol } from "./protocol.js";
import { macMatches } from "../util/mac.js";
import { TpapTransport } from "./TpapTransport.js";
import type {
  BulbSysinfoLike,
  DeviceSysinfo,
  KasaCredentials,
  PlugSysinfoLike,
  TransportType,
} from "./types.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type KlapDevice = KlapPlug | KlapBulb;

/** What a device record needs from its transport. */
export interface DeviceTransport {
  send(request: object): Promise<object>;
  close(): void;
}

export interface DeviceRecord {
  device: KlapDevice;
  /** The handshaken transport, or a SerializedTransport shared by a strip's outlets. */
  transport: DeviceTransport;
  protocol: TransportType;
  online: boolean;
  failCount: number;
}

interface DiscoveryOptions {
  credentials?: KasaCredentials;
  devices?: Array<{ host: string; port?: number }>;
  broadcast?: string;
  discoveryInterval: number;
  timeout?: number;
  deviceTypes?: Array<"plug" | "bulb">;
  macAddresses?: string[];
  excludeMacAddresses?: string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT = 5_000;
const TCP_PROBE_TIMEOUT = 2_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Quick TCP connect check to see if a port is open.
 */
function isPortOpen(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();

    const cleanup = () => {
      socket.removeAllListeners();
      socket.destroy();
    };

    socket.setTimeout(timeoutMs);

    socket.on("connect", () => {
      cleanup();
      resolve(true);
    });

    socket.on("timeout", () => {
      cleanup();
      resolve(false);
    });

    socket.on("error", () => {
      cleanup();
      resolve(false);
    });

    socket.connect(port, host);
  });
}

/**
 * Derive /24 subnet IPs from a broadcast address (e.g. '10.10.1.255').
 * Returns the 254 usable host IPs (.1 through .254).
 */
function subnetIpsFromBroadcast(broadcast: string): string[] {
  const parts = broadcast.split(".");
  if (parts.length !== 4) return [];

  const prefix = parts.slice(0, 3).join(".");
  const ips: string[] = [];
  for (let i = 1; i <= 254; i += 1) {
    ips.push(`${prefix}.${i}`);
  }
  return ips;
}

/**
 * Detect which authenticated protocol a device on port 80 speaks.
 * Returns the detected protocol type, or null if neither responds.
 */
async function detectProtocol(
  host: string,
  port: number,
  timeoutMs: number,
  debug?: (msg: string) => void,
): Promise<TransportType | null> {
  // TPAP devices expose exact transport metadata through login/discover.
  // Check first because some firmware serves a generic HTTP 200 response from
  // the KLAP endpoint and returns error_code=1003 to an AES probe.
  try {
    const resp = await httpPost(
      `http://${host}:${port}/`,
      JSON.stringify({ method: "login", params: { sub_method: "discover" } }),
      { "Content-Type": "application/json; charset=UTF-8" },
      timeoutMs,
    );
    if (resp.statusCode === 200) {
      const result = JSON.parse(resp.body.toString("utf-8"));
      const advertisedScheme = String(
        result?.result?.mgt_encrypt_schm?.encrypt_type ?? "",
      ).toUpperCase();
      if (
        result?.error_code === 0 &&
        result?.result?.tpap &&
        (result.result.tpap_preferred === true || advertisedScheme === "TPAP")
      ) {
        debug?.(`${host}: detected TPAP protocol`);
        return "tpap";
      }
    }
  } catch (err) {
    debug?.(
      `${host}: TPAP probe failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Try KLAP handshake1 (POST /app/handshake1 with 16 random bytes)
  try {
    const seed = crypto.randomBytes(16);
    const resp = await httpPost(
      `http://${host}:${port}/app/handshake1`,
      seed,
      { "Content-Type": "application/octet-stream" },
      timeoutMs,
    );
    if (resp.statusCode === 200 && resp.body.length === 48) {
      return "klap";
    }
    debug?.(
      `${host}: KLAP probe returned status ${resp.statusCode}, length ${resp.body.length}`,
    );
  } catch (err) {
    debug?.(
      `${host}: KLAP probe failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Try AES handshake (POST /app with JSON handshake)
  try {
    const resp = await httpPost(
      `http://${host}:${port}/app`,
      JSON.stringify({ method: "handshake", params: { key: "" } }),
      { "Content-Type": "application/json" },
      timeoutMs,
    );
    if (resp.statusCode === 200) {
      try {
        const result = JSON.parse(resp.body.toString("utf-8"));
        // AES devices respond with error_code (even if non-zero, it means the
        // endpoint exists and speaks the AES protocol)
        if (result.error_code !== undefined) {
          debug?.(`${host}: detected AES protocol (error_code=${result.error_code})`);
          return "aes";
        }
      } catch (err) {
        debug?.(
          `${host}: AES JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } catch (err) {
    debug?.(
      `${host}: AES probe failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return null;
}

/**
 * Determine device type from sysinfo's type or mic_type field.
 */
function classifyDevice(sysinfo: DeviceSysinfo): "plug" | "bulb" | null {
  const typeStr = (sysinfo.type ?? sysinfo.mic_type ?? "").toUpperCase();
  if (typeStr.includes("SMARTPLUGSWITCH")) return "plug";
  if (typeStr.includes("KASAPLUG")) return "plug"; // SMART.KASAPLUG
  if (typeStr.includes("KASASWITCH")) return "plug"; // SMART.KASASWITCH
  if (typeStr.includes("SMARTBULB")) return "bulb";
  if (typeStr.includes("KASABULB")) return "bulb"; // SMART.KASABULB
  return null;
}

/**
 * Translate a SMART protocol get_device_info response into DeviceSysinfo.
 */
function smartInfoToSysinfo(info: Record<string, unknown>): DeviceSysinfo {
  let alias = String(info.nickname ?? info.alias ?? "");
  try {
    if (info.nickname)
      alias = Buffer.from(String(info.nickname), "base64").toString("utf-8");
  } catch {
    /* base64 decode failed, use raw nickname value */
  }

  return {
    deviceId: String(info.device_id ?? ""),
    alias,
    model: String(info.model ?? ""),
    mac: String(info.mac ?? "").replace(/-/g, ":"),
    sw_ver: String(info.fw_ver ?? ""),
    hw_ver: String(info.hw_ver ?? ""),
    type: String(info.type ?? ""),
    relay_state: info.device_on === true ? 1 : 0,
  };
}

// ---------------------------------------------------------------------------
// KlapDiscovery
// ---------------------------------------------------------------------------

export class KlapDiscovery extends EventEmitter {
  private readonly credentials: KasaCredentials | undefined;
  private readonly explicitDevices: Array<{ host: string; port: number }>;
  private readonly broadcast: string | undefined;
  private readonly discoveryInterval: number;
  private readonly timeout: number;
  private readonly deviceTypes: Array<"plug" | "bulb">;
  private readonly macAddresses: string[];
  private readonly excludeMacAddresses: string[];

  /** Keyed by device ID (child ID for strip outlets). Shared with multiOutlet.ts. */
  readonly knownDevices: Map<string, DeviceRecord> = new Map();
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(options: DiscoveryOptions) {
    super();
    this.credentials = options.credentials;
    this.explicitDevices = (options.devices ?? []).map((d) => ({
      host: d.host,
      port: d.port ?? 80,
    }));
    this.broadcast = options.broadcast;
    this.discoveryInterval = options.discoveryInterval;
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this.deviceTypes = options.deviceTypes ?? [];
    this.macAddresses = options.macAddresses ?? [];
    this.excludeMacAddresses = options.excludeMacAddresses ?? [];
  }

  /**
   * Apply the user's device filters with the same semantics as the legacy
   * client: an empty list means no restriction. Returns why the device is
   * filtered out, or null when it is allowed.
   */
  private filterReason(deviceClass: "plug" | "bulb", mac: string): string | null {
    if (this.deviceTypes.length > 0 && !this.deviceTypes.includes(deviceClass)) {
      return `device type '${deviceClass}' is not in deviceTypes`;
    }
    if (this.macAddresses.length > 0 && !macMatches(mac, this.macAddresses)) {
      return "MAC address is not in macAddresses";
    }
    if (macMatches(mac, this.excludeMacAddresses)) {
      return "MAC address is in excludeMacAddresses";
    }
    return null;
  }

  /**
   * Begin periodic discovery. Runs an initial probe immediately, then
   * repeats every `discoveryInterval` ms.
   */
  start(): void {
    if (this.running) return;
    this.running = true;

    // Run immediately, then on interval
    void this.runDiscoveryCycle();
    this.intervalTimer = setInterval(() => {
      void this.runDiscoveryCycle();
    }, this.discoveryInterval);
  }

  /**
   * Stop discovery and close all transport sessions.
   */
  stop(): void {
    this.running = false;

    if (this.intervalTimer != null) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }

    for (const record of this.knownDevices.values()) {
      record.transport.close();
    }
  }

  /**
   * Returns the map of currently known devices keyed by device ID.
   */
  getDevices(): Map<string, KlapDevice> {
    const result = new Map<string, KlapDevice>();
    for (const [id, record] of this.knownDevices) {
      result.set(id, record.device);
    }
    return result;
  }

  // -----------------------------------------------------------------------
  // Discovery cycle
  // -----------------------------------------------------------------------

  private discoveryInProgress = false;

  private async runDiscoveryCycle(): Promise<void> {
    // Prevent overlapping cycles
    if (this.discoveryInProgress) return;
    this.discoveryInProgress = true;

    try {
      // 1. Check existing devices are still online
      await this.checkExistingDevices();

      // 2. Build candidate list
      const candidates = await this.buildCandidateList();

      if (candidates.length === 0) {
        this.emit(
          "debug",
          "Discovery cycle: no new candidates to probe " +
            `(${this.knownDevices.size} known devices)`,
        );
      } else {
        this.emit("debug", `Discovery cycle: probing ${candidates.length} candidates`);
      }

      // 3. Probe each candidate (with concurrency limit and per-probe timeout)
      const CONCURRENCY = 10;
      const PROBE_TIMEOUT = this.timeout * 4;
      let probed = 0;
      let found = 0;
      const prevSize = this.knownDevices.size;

      for (let i = 0; i < candidates.length; i += CONCURRENCY) {
        const batch = candidates.slice(i, i + CONCURRENCY);
        await Promise.allSettled(
          batch.map((c) =>
            withTimeout(this.probeCandidate(c.host, c.port), PROBE_TIMEOUT),
          ),
        );
        probed += batch.length;
      }

      found = this.knownDevices.size - prevSize;
      if (candidates.length > 0) {
        this.emit(
          "debug",
          `Discovery cycle complete: probed ${probed} candidates, ` +
            `${found} new devices (${this.knownDevices.size} total)`,
        );
      }
    } catch (err) {
      this.emit("error", err);
    } finally {
      this.discoveryInProgress = false;
    }
  }

  /**
   * Check all known devices by sending getSysInfo. If a device fails to
   * respond, mark it offline and emit 'device-offline'.
   */
  private async checkExistingDevices(): Promise<void> {
    const checks = Array.from(this.knownDevices.entries()).map(
      async ([_id, record]) => {
        try {
          await record.device.getSysInfo();
          record.failCount = 0;
          if (!record.online) {
            record.online = true;
            this.emit("device-online", record.device);
          }
        } catch (err) {
          record.failCount += 1;
          this.emit(
            "debug",
            `getSysInfo failed for ${record.device.host} ` +
              `(failCount: ${record.failCount}): ${err}`,
          );
          if (record.online && record.failCount >= 3) {
            record.online = false;
            this.emit("device-offline", record.device);
          }
        }
      },
    );

    await Promise.allSettled(checks);
  }

  /**
   * Build the list of IPs to probe. Combines explicit device list with
   * optional subnet scanning.
   */
  private async buildCandidateList(): Promise<Array<{ host: string; port: number }>> {
    // Collect all known hosts so we can skip them
    const knownHosts = new Set<string>();
    for (const record of this.knownDevices.values()) {
      if (record.online) {
        knownHosts.add(record.device.host);
      }
    }

    const candidates: Array<{ host: string; port: number }> = [];

    // Add explicit devices that are not already known and online
    for (const d of this.explicitDevices) {
      if (!knownHosts.has(d.host)) {
        candidates.push(d);
      }
    }

    // Subnet scan if broadcast address is provided
    if (this.broadcast) {
      const subnetIps = subnetIpsFromBroadcast(this.broadcast);
      const unknownIps = subnetIps.filter((ip) => {
        // Skip IPs that are already known+online or already in explicit list
        if (knownHosts.has(ip)) return false;
        if (candidates.some((c) => c.host === ip)) return false;
        return true;
      });

      // TCP probe for open port 80 with concurrency limit
      const SCAN_CONCURRENCY = 50;
      for (let i = 0; i < unknownIps.length; i += SCAN_CONCURRENCY) {
        const batch = unknownIps.slice(i, i + SCAN_CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map(async (ip) => {
            const open = await isPortOpen(ip, 80, TCP_PROBE_TIMEOUT);
            return { ip, open };
          }),
        );

        for (const result of results) {
          if (result.status === "fulfilled" && result.value.open) {
            candidates.push({ host: result.value.ip, port: 80 });
          }
        }
      }
    }

    return candidates;
  }

  /**
   * Probe a single candidate IP:
   * 1. Detect protocol (TPAP, KLAP, or AES)
   * 2. Create transport and complete handshake
   * 3. Fetch sysinfo to identify the device
   * 4. Create adapter and emit events
   */
  private async probeCandidate(host: string, port: number): Promise<void> {
    // Skip if already known and online
    for (const record of this.knownDevices.values()) {
      if (record.device.host === host && record.online) {
        return;
      }
    }

    const result = await this.establishTransport(host, port);
    if (result == null) return;

    const { transport, protocol } = result;

    const sysinfo = await this.fetchSysinfo(transport);
    if (!sysinfo) {
      this.emit(
        "debug",
        `${host}: ${protocol} handshake succeeded but sysinfo fetch failed, closing`,
      );
      transport.close();
      return;
    }

    this.registerDevice(host, port, transport, protocol, sysinfo);
  }

  /**
   * Detect which protocol the device speaks, create the appropriate
   * transport, and complete the handshake. Returns null if the device
   * does not respond to either protocol.
   */
  private async establishTransport(
    host: string,
    port: number,
  ): Promise<{
    transport: KlapTransport | AesTransport | TpapTransport;
    protocol: TransportType;
  } | null> {
    const protocol = await detectProtocol(host, port, this.timeout, (msg) =>
      this.emit("debug", msg),
    );
    if (protocol == null) return null;

    const transport =
      protocol === "klap"
        ? new KlapTransport({
            host,
            port,
            credentials: this.credentials,
            timeout: this.timeout,
          })
        : protocol === "tpap"
          ? new TpapTransport({
              host,
              port,
              credentials: this.credentials,
              timeout: this.timeout,
            })
          : new AesTransport({
              host,
              port,
              credentials: this.credentials,
              timeout: this.timeout,
            });

    try {
      await transport.handshake();
    } catch (err) {
      this.emit(
        "warning",
        `${host}: ${protocol} handshake failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      transport.close();
      return null;
    }

    return { transport, protocol };
  }

  /**
   * Fetch device sysinfo by trying the legacy IOT protocol first,
   * then falling back to the SMART protocol.
   */
  private async fetchSysinfo(
    transport: KlapTransport | AesTransport | TpapTransport,
  ): Promise<DeviceSysinfo | undefined> {
    // Try legacy IOT: system.get_sysinfo
    const iotResult = await tryCatch(async () => {
      const response = (await transport.send({
        system: { get_sysinfo: {} },
      })) as { system?: { get_sysinfo?: DeviceSysinfo } };
      return response?.system?.get_sysinfo;
    });
    if (iotResult.ok && iotResult.value?.deviceId) return iotResult.value;

    // Fall back to SMART protocol: get_device_info
    const smartResult = await tryCatch(async () => {
      const response = (await transport.send({
        method: "get_device_info",
      })) as { result?: Record<string, unknown> };
      if (response?.result && (response.result.device_id || response.result.deviceId)) {
        return smartInfoToSysinfo(response.result);
      }
      return undefined;
    });
    if (smartResult.ok && smartResult.value) return smartResult.value;

    return undefined;
  }

  /**
   * Classify the device, then either update an existing record or create
   * a new adapter and emit discovery events.
   */
  private registerDevice(
    host: string,
    port: number,
    transport: KlapTransport | AesTransport | TpapTransport,
    protocol: TransportType,
    sysinfo: DeviceSysinfo,
  ): void {
    const deviceClass = classifyDevice(sysinfo);
    if (deviceClass == null) {
      this.emit(
        "error",
        new Error(
          `Unrecognized device type '${sysinfo.type ?? sysinfo.mic_type}' ` +
            `for ${sysinfo.alias} (${sysinfo.model}) at ${host}`,
        ),
      );
      transport.close();
      return;
    }

    // IOT bulbs and light strips report their MAC as mic_mac, not mac
    const { mac, mic_mac, ethernet_mac } = sysinfo as Partial<
      Record<"mac" | "mic_mac" | "ethernet_mac", string>
    >;
    const filterReason = this.filterReason(
      deviceClass,
      mac ?? mic_mac ?? ethernet_mac ?? "",
    );
    if (filterReason != null) {
      this.emit(
        "debug",
        `${host}: skipping ${sysinfo.alias} (${sysinfo.model}): ${filterReason}`,
      );
      transport.close();
      return;
    }

    // Multi-outlet IOT strips (EP40, HS300) register one plug per outlet
    if (
      deviceClass === "plug" &&
      registerChildOutlets(this, host, port, transport, protocol, sysinfo)
    ) {
      return;
    }

    // Check if this device was previously known (by device ID)
    const existingRecord = this.knownDevices.get(sysinfo.deviceId);
    if (existingRecord != null) {
      existingRecord.transport.close();
      existingRecord.transport = transport;
      existingRecord.protocol = protocol;
      existingRecord.device.host = host;
      existingRecord.device.port = port;
      existingRecord.online = true;
      existingRecord.failCount = 0;
      this.emit("device-online", existingRecord.device);
      return;
    }

    // Create new adapter
    const deviceProtocol = isSmartDevice(sysinfo.type) ? SmartProtocol : IotProtocol;
    let device: KlapDevice;
    if (deviceClass === "plug") {
      device = new KlapPlug(
        host,
        port,
        sysinfo as PlugSysinfoLike,
        transport,
        deviceProtocol,
        protocol,
      );
    } else {
      device = new KlapBulb(
        host,
        port,
        sysinfo as BulbSysinfoLike,
        transport,
        deviceProtocol,
        protocol,
      );
    }

    this.knownDevices.set(sysinfo.deviceId, {
      device,
      transport,
      protocol,
      online: true,
      failCount: 0,
    });

    this.emit("device-new", device);
  }
}
