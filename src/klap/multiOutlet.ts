/**
 * Multi-outlet strip support (EP40, HS300, KP303 and similar IOT strips) for
 * authenticated HTTP transports.
 *
 * Discovery finds one device per IP. A strip lists its outlets in
 * `sysinfo.children`, so each outlet becomes its own KlapPlug keyed by the
 * child ID. That is the ID the legacy port 9999 client uses for strip outlets,
 * so HomeKit accessories created by either path map to the same UUID.
 */

import type { DeviceRecord, DeviceTransport } from "./KlapDiscovery.js";
import { KlapPlug } from "./KlapPlug.js";
import { type DeviceProtocol, IotProtocol, isSmartDevice } from "./protocol.js";
import type {
  ChildOutletSysinfo,
  DeviceSysinfo,
  PlugSysinfoLike,
  TransportType,
} from "./types.js";

/** The parts of KlapDiscovery that child outlet registration needs. */
export interface OutletRegistry {
  readonly knownDevices: Map<string, DeviceRecord>;
  emit(event: "device-new" | "device-online", device: DeviceRecord["device"]): boolean;
}

/**
 * Runs requests one at a time. Every outlet of a strip talks to the device
 * through one of these, because a KLAP session needs strictly ordered sequence
 * numbers and overlapping requests from two outlets would break it.
 *
 * The inner transport can be replaced when the strip is found again (for
 * example at a new IP), so the outlets keep their transport reference.
 */
export class SerializedTransport implements DeviceTransport {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private inner: DeviceTransport) {}

  send(request: object): Promise<object> {
    // Read `inner` when the request runs, so queued requests use a replacement.
    const run = this.tail.then(() => this.inner.send(request));
    this.tail = run.catch(() => undefined);
    return run;
  }

  replaceInner(inner: DeviceTransport): void {
    if (inner === this.inner) return;
    this.inner.close();
    this.inner = inner;
  }

  close(): void {
    this.inner.close();
  }
}

/**
 * Same normalisation as tplink-smarthome-api: a one or two character child ID
 * is an index that gets the parent deviceId prepended.
 */
export function normalizeChildId(parentId: string, childId: string): string {
  if (childId.length === 1) return `${parentId}0${childId}`;
  if (childId.length === 2) return `${parentId}${childId}`;
  return childId;
}

function findChild(
  parent: DeviceSysinfo,
  childId: string,
): ChildOutletSysinfo | undefined {
  return parent.children?.find(
    (child) => normalizeChildId(parent.deviceId, child.id) === childId,
  );
}

/** Sysinfo for one outlet: the parent's fields with the outlet's id, alias and state. */
export function childSysinfo(
  parent: DeviceSysinfo,
  child: ChildOutletSysinfo,
): PlugSysinfoLike {
  const { children: _children, ...rest } = parent;
  return {
    ...rest,
    deviceId: normalizeChildId(parent.deviceId, child.id),
    alias: child.alias || parent.alias,
    relay_state: child.state === 1 ? 1 : 0,
  };
}

/**
 * IOT protocol for one outlet of a strip. Commands carry
 * `context.child_ids`, the convention tplink-smarthome-api uses for strip
 * outlets over the legacy port 9999 protocol.
 *
 * NOTE: the same command shape over KLAP has not been verified on real EP40
 * firmware. It was only tested against fake transports.
 */
export function createChildProtocol(childId: string): DeviceProtocol {
  return {
    async fetchSysInfo(transport) {
      const parent = await IotProtocol.fetchSysInfo(transport);
      const child = parent && findChild(parent, childId);
      return parent && child ? childSysinfo(parent, child) : undefined;
    },

    async sendSetPowerState(transport, value) {
      await transport.send({
        context: { child_ids: [childId] },
        system: { set_relay_state: { state: value ? 1 : 0 } },
      });
    },

    // Per-outlet energy data (HS300) needs its own request shape; not supported.
    async fetchEmeterRealtime() {
      return undefined;
    },
  };
}

/**
 * Register each outlet of a multi-outlet IOT strip as its own plug.
 *
 * Returns true when the device was a strip and its outlets were registered (or
 * re-registered). Returns false when the caller should register the device as
 * a single plug: no children, or a SMART protocol device, whose child devices
 * use a different API.
 */
export function registerChildOutlets(
  registry: OutletRegistry,
  host: string,
  port: number,
  transport: DeviceTransport,
  protocol: TransportType,
  sysinfo: DeviceSysinfo,
): boolean {
  const { children } = sysinfo;
  if (!Array.isArray(children) || children.length === 0) return false;
  if (isSmartDevice(sysinfo.type)) return false;

  const outlets = children
    .filter((child) => typeof child?.id === "string" && child.id.length > 0)
    .map((child) => childSysinfo(sysinfo, child));
  if (outlets.length === 0) return false;

  // Reuse the strip's existing queue if any outlet is already known, so that
  // every outlet keeps sharing one serialized transport.
  const existingQueue = outlets
    .map((info) => registry.knownDevices.get(info.deviceId)?.transport)
    .find((t): t is SerializedTransport => t instanceof SerializedTransport);
  const shared = existingQueue ?? new SerializedTransport(transport);
  shared.replaceInner(transport);

  for (const info of outlets) {
    const existing = registry.knownDevices.get(info.deviceId);
    if (existing != null) {
      if (existing.transport !== shared) existing.transport.close();
      existing.transport = shared;
      existing.protocol = protocol;
      existing.device.host = host;
      existing.device.port = port;
      existing.online = true;
      existing.failCount = 0;
      registry.emit("device-online", existing.device);
      continue;
    }

    const device = new KlapPlug(
      host,
      port,
      info,
      shared,
      createChildProtocol(info.deviceId),
      protocol,
    );
    registry.knownDevices.set(info.deviceId, {
      device,
      transport: shared,
      protocol,
      online: true,
      failCount: 0,
    });
    registry.emit("device-new", device);
  }

  return true;
}
