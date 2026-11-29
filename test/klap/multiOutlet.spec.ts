import { HomebridgeAPI } from "homebridge/lib/api";
import { describe, expect, it, vi } from "vitest";

import { KlapDiscovery } from "../../src/klap/KlapDiscovery.js";
import type { KlapPlug } from "../../src/klap/KlapPlug.js";
import { normalizeChildId } from "../../src/klap/multiOutlet.js";
import type { DeviceSysinfo } from "../../src/klap/types.js";
import { TplinkSmarthomePlatform } from "../../src/TplinkSmarthomePlatform.js";

const PARENT_ID = "800659AF9E19A2093F0923FF7A5FBC6F21AD156D";
const CHILD_0 = `${PARENT_ID}00`;
const CHILD_1 = `${PARENT_ID}01`;

/** EP40 sysinfo as reported over KLAP: no `type`, only `mic_type`. */
function ep40(states: [number, number] = [0, 0]): DeviceSysinfo {
  return {
    deviceId: PARENT_ID,
    alias: "TP-LINK_Smart Plug_3160",
    model: "EP40(US)",
    mac: "AA:BB:CC:DD:EE:40",
    sw_ver: "1.1.0 Build 250225 Rel.171723",
    hw_ver: "1.0",
    mic_type: "IOT.SMARTPLUGSWITCH",
    children: [
      { id: CHILD_0, state: states[0], alias: "Front door 1" },
      { id: CHILD_1, state: states[1], alias: "Front door 2" },
    ],
  };
}

function hs103(): DeviceSysinfo {
  return {
    deviceId: "8006HS103DEVICEID",
    alias: "Lamp",
    model: "HS103(US)",
    mac: "B4:B0:24:B5:31:ED",
    sw_ver: "1.1.3",
    hw_ver: "5.0",
    mic_type: "IOT.SMARTPLUGSWITCH",
    relay_state: 1,
  };
}

function fakeTransport(sysinfo: DeviceSysinfo = ep40()) {
  return {
    send: vi.fn(async (request: object): Promise<object> => {
      if ("system" in request && "get_sysinfo" in (request.system as object)) {
        return { system: { get_sysinfo: sysinfo } };
      }
      return { system: { set_relay_state: { err_code: 0 } } };
    }),
    close: vi.fn(),
  };
}

function setup() {
  const discovery = new KlapDiscovery({ discoveryInterval: 10_000 });
  const deviceNew = vi.fn();
  const deviceOnline = vi.fn();
  discovery.on("device-new", deviceNew);
  discovery.on("device-online", deviceOnline);
  discovery.on("debug", () => {});
  discovery.on("error", () => {});

  const register = (
    sysinfo: DeviceSysinfo,
    transport = fakeTransport(sysinfo),
    host = "192.0.2.194",
  ) => {
    (discovery as any).registerDevice(host, 80, transport, "klap", sysinfo);
    return transport;
  };

  const plugs = () => [...discovery.getDevices().values()] as KlapPlug[];
  const plug = (id: string) => discovery.getDevices().get(id) as KlapPlug;

  return { discovery, deviceNew, deviceOnline, register, plugs, plug };
}

describe("KlapDiscovery multi-outlet strips", () => {
  it("registers one plug per EP40 outlet, keyed by child ID", () => {
    const { discovery, deviceNew, register, plug } = setup();

    register(ep40());

    expect(deviceNew).toHaveBeenCalledTimes(2);
    expect([...discovery.getDevices().keys()]).toEqual([CHILD_0, CHILD_1]);
    expect(plug(CHILD_0).alias).toBe("Front door 1");
    expect(plug(CHILD_1).alias).toBe("Front door 2");
    expect(plug(CHILD_0).id).toBe(CHILD_0);
    expect(plug(CHILD_0).model).toBe("EP40(US)");
    expect(plug(CHILD_0).deviceType).toBe("plug");
    expect(plug(CHILD_0).sysInfo).not.toHaveProperty("children");
  });

  it("takes each outlet's relay state from its child entry", () => {
    const { register, plug } = setup();

    register(ep40([1, 0]));

    expect(plug(CHILD_0).relayState).toBe(true);
    expect(plug(CHILD_1).relayState).toBe(false);
  });

  it("falls back to the parent alias when a child has none", () => {
    const { register, plug } = setup();
    const sysinfo = ep40();
    sysinfo.children![1] = { id: CHILD_1, state: 0 };

    register(sysinfo);

    expect(plug(CHILD_1).alias).toBe("TP-LINK_Smart Plug_3160");
  });

  it("expands short child IDs like tplink-smarthome-api does", () => {
    const { discovery, register } = setup();
    const sysinfo = ep40();
    sysinfo.children = [
      { id: "00", state: 0, alias: "A" },
      { id: "1", state: 0, alias: "B" },
    ];

    register(sysinfo);

    expect([...discovery.getDevices().keys()]).toEqual([CHILD_0, CHILD_1]);
    expect(normalizeChildId(PARENT_ID, CHILD_0)).toBe(CHILD_0);
  });

  it("switches one outlet with context.child_ids and updates only that outlet", async () => {
    const { register, plug } = setup();
    const transport = register(ep40());

    await plug(CHILD_1).setPowerState(true);

    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(transport.send).toHaveBeenCalledWith({
      context: { child_ids: [CHILD_1] },
      system: { set_relay_state: { state: 1 } },
    });
    expect(plug(CHILD_1).relayState).toBe(true);
    expect(plug(CHILD_0).relayState).toBe(false);
  });

  it("reads each outlet's state from the parent sysinfo on refresh", async () => {
    const { register, plug } = setup();
    const transport = register(ep40());
    transport.send.mockResolvedValue({ system: { get_sysinfo: ep40([0, 1]) } });
    const powerUpdate = vi.fn();
    plug(CHILD_1).on("power-update", powerUpdate);

    await plug(CHILD_0).getSysInfo();
    await plug(CHILD_1).getSysInfo();

    expect(transport.send).toHaveBeenCalledWith({ system: { get_sysinfo: {} } });
    expect(plug(CHILD_0).relayState).toBe(false);
    expect(plug(CHILD_1).relayState).toBe(true);
    expect(plug(CHILD_1).alias).toBe("Front door 2");
    expect(powerUpdate).toHaveBeenCalledWith(true);
  });

  it("does not report energy data for strip outlets", async () => {
    const { register, plug } = setup();
    const transport = register(ep40());

    await plug(CHILD_0).emeter.getRealtime();

    expect(transport.send).not.toHaveBeenCalled();
  });

  it("never overlaps requests from different outlets on the shared transport", async () => {
    const { register, plug } = setup();
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const transport = fakeTransport();
    transport.send.mockImplementation(async (request: any) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(request.context?.child_ids?.[0] ?? "sysinfo");
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { system: { get_sysinfo: ep40() } };
    });
    register(ep40(), transport);

    await Promise.all([
      plug(CHILD_0).setPowerState(true),
      plug(CHILD_1).setPowerState(true),
      plug(CHILD_0).getSysInfo(),
      plug(CHILD_1).setPowerState(false),
    ]);

    expect(maxActive).toBe(1);
    expect(order).toEqual([CHILD_0, CHILD_1, "sysinfo", CHILD_1]);
  });

  it("keeps the queue running after a failed request", async () => {
    const { register, plug } = setup();
    const transport = register(ep40());
    transport.send.mockRejectedValueOnce(new Error("timeout"));

    const results = await Promise.allSettled([
      plug(CHILD_0).setPowerState(true),
      plug(CHILD_1).setPowerState(true),
    ]);

    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    expect(transport.send).toHaveBeenCalledTimes(2);
  });

  it("re-registers a strip at a new IP without duplicating outlets", async () => {
    const { discovery, deviceNew, deviceOnline, register, plug } = setup();
    const oldTransport = register(ep40());
    const original = plug(CHILD_0);
    const record = (discovery as any).knownDevices.get(CHILD_0);
    record.failCount = 3;
    record.online = false;

    const newTransport = register(ep40(), fakeTransport(), "192.0.2.200");

    expect(deviceNew).toHaveBeenCalledTimes(2);
    expect(deviceOnline).toHaveBeenCalledTimes(2);
    expect(discovery.getDevices().size).toBe(2);
    expect(plug(CHILD_0)).toBe(original);
    expect(plug(CHILD_0).host).toBe("192.0.2.200");
    expect(plug(CHILD_1).host).toBe("192.0.2.200");
    expect(record.failCount).toBe(0);
    expect(record.online).toBe(true);
    expect(record.transport).toBe(
      (discovery as any).knownDevices.get(CHILD_1).transport,
    );
    expect(oldTransport.close).toHaveBeenCalledTimes(1);
    expect(newTransport.close).not.toHaveBeenCalled();

    // Requests now go to the new transport
    await plug(CHILD_0).setPowerState(true);
    expect(newTransport.send).toHaveBeenCalledTimes(1);
    expect(oldTransport.send).not.toHaveBeenCalled();
  });

  it("leaves a single plug without children unchanged", () => {
    const { discovery, deviceNew, register, plug } = setup();
    const transport = register(hs103());

    expect(deviceNew).toHaveBeenCalledTimes(1);
    expect([...discovery.getDevices().keys()]).toEqual(["8006HS103DEVICEID"]);
    expect(plug("8006HS103DEVICEID").relayState).toBe(true);
    expect((discovery as any).knownDevices.get("8006HS103DEVICEID").transport).toBe(
      transport,
    );
  });

  it("registers a plug with an empty children array as a single plug", () => {
    const { discovery, deviceNew, register } = setup();

    register({ ...hs103(), children: [] });

    expect(deviceNew).toHaveBeenCalledTimes(1);
    expect([...discovery.getDevices().keys()]).toEqual(["8006HS103DEVICEID"]);
  });

  it("does not treat a SMART protocol device with children as a strip", () => {
    const { discovery, deviceNew, register } = setup();

    register({ ...ep40(), mic_type: undefined, type: "SMART.KASAPLUG" });

    expect(deviceNew).toHaveBeenCalledTimes(1);
    expect([...discovery.getDevices().keys()]).toEqual([PARENT_ID]);
  });

  it("applies MAC filters to strips before registering outlets", () => {
    const discovery = new KlapDiscovery({
      discoveryInterval: 10_000,
      excludeMacAddresses: ["AA:BB:CC:DD:EE:40"],
    });
    discovery.on("debug", () => {});
    const transport = fakeTransport();

    (discovery as any).registerDevice("192.0.2.194", 80, transport, "klap", ep40());

    expect(discovery.getDevices().size).toBe(0);
    expect(transport.close).toHaveBeenCalledTimes(1);
  });
});

describe("TplinkSmarthomePlatform with a KLAP strip", () => {
  it("creates a separate accessory for each outlet", () => {
    const log = Object.assign(() => {}, {
      prefix: "",
      debug: () => {},
      error: () => {},
      info: () => {},
      success: () => {},
      log: () => {},
      warn: () => {},
    });
    const api = new HomebridgeAPI();
    const platform = new TplinkSmarthomePlatform(
      log as any,
      {
        platform: "",
        name: "tplink",
        kasaUsername: "user@example.com",
        kasaPassword: "password",
      },
      api,
    );
    vi.spyOn(api, "registerPlatformAccessories").mockImplementation(() => {});
    const discovery = platform["klapDiscovery"]!;

    (discovery as any).registerDevice(
      "192.0.2.194",
      80,
      fakeTransport(),
      "klap",
      ep40(),
    );

    const devices = platform["homekitDevicesById"];
    expect([...devices.keys()]).toEqual([CHILD_0, CHILD_1]);
    const uuids = [...devices.values()].map((d: any) => d.homebridgeAccessory.UUID);
    expect(uuids).toEqual([
      api.hap.uuid.generate(CHILD_0),
      api.hap.uuid.generate(CHILD_1),
    ]);
  });
});
