/**
 * Shared types for authenticated HTTP transports.
 */

// -- Credentials --

export interface KasaCredentials {
  username: string;
  password: string;
}

// -- Transport --

export type TransportType = "klap" | "aes" | "tpap";

// -- Session state --

export interface KlapSessionState {
  cookie: string;
  encryptionKey: Buffer;
  decryptionKey: Buffer;
  sequenceNumber: number;
  expiry: number;
}

export interface AesSessionState {
  cookie: string;
  key: Buffer;
  iv: Buffer;
  token: string;
  expiry: number;
}

// -- Device sysinfo --

export interface DeviceSysinfo {
  deviceId: string;
  alias: string;
  model: string;
  mac: string;
  sw_ver: string;
  hw_ver: string;
  type?: string;
  mic_type?: string;
  relay_state?: 0 | 1;
  feature?: string;
  dev_name?: string;
  latitude_i?: number;
  longitude_i?: number;
  rssi?: number;
  /** Outlets of a multi-outlet IOT strip such as the EP40 or HS300. */
  children?: ChildOutletSysinfo[];
}

/** One entry of `sysinfo.children` on a multi-outlet IOT strip. */
export interface ChildOutletSysinfo {
  /** Usually the parent deviceId plus a two-digit index; some firmware sends only the index. */
  id: string;
  state: number;
  alias?: string;
  on_time?: number;
  next_action?: unknown;
}

export interface PlugSysinfoLike extends DeviceSysinfo {
  relay_state: 0 | 1;
  brightness?: number;
}

export interface BulbSysinfoLike extends DeviceSysinfo {
  light_state: LightStateLike;
  is_dimmable?: 0 | 1;
  is_color?: 0 | 1;
  is_variable_color_temp?: 0 | 1;
  /** LED segment count; present and non-zero only on light strips. */
  length?: number;
}

// -- Light state --

export interface LightStateLike {
  on_off?: 0 | 1;
  brightness?: number;
  color_temp?: number;
  hue?: number;
  saturation?: number;
  dft_on_state?: {
    brightness?: number;
    color_temp?: number;
    hue?: number;
    saturation?: number;
  };
}

// -- Energy monitoring --

export interface EmeterRealtime {
  current?: number;
  power?: number;
  voltage?: number;
  total?: number;
}

// -- Discovery --

export interface DeviceDiscoveryInfo {
  host: string;
  port: number;
  protocol: TransportType;
  sysinfo: DeviceSysinfo;
}
