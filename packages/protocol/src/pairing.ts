import { z } from "zod";

export const HealthResponseSchema = z.looseObject({
  ok: z.literal(true),
  version: z.string().optional(),
  minAndroidVersionCode: z.number().int().nonnegative().optional(),
  instanceId: z.string().optional(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const PairRequestSchema = z.strictObject({
  code: z.string().optional(),
  name: z.string().optional(),
  publicKey: z.string().optional(),
});
export type PairRequest = z.infer<typeof PairRequestSchema>;

export const PublicDeviceSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
  lastSeen: z.number().nullable(),
  revoked: z.boolean(),
  hasKey: z.boolean(),
});
export type PublicDevice = z.infer<typeof PublicDeviceSchema>;

export const PairResponseSchema = z.looseObject({
  token: z.string(),
  device: PublicDeviceSchema,
  server: z.string().nullable(),
  name: z.string().optional(),
  instanceId: z.string().optional(),
});
export type PairResponse = z.infer<typeof PairResponseSchema>;

export const DeviceListResponseSchema = z.looseObject({
  devices: z.array(PublicDeviceSchema),
});
export type DeviceListResponse = z.infer<typeof DeviceListResponseSchema>;

export const DeviceKeyRequestSchema = z.strictObject({
  publicKey: z.string().optional(),
});
export type DeviceKeyRequest = z.infer<typeof DeviceKeyRequestSchema>;

export const DeviceKeyResponseSchema = z.looseObject({
  ok: z.boolean(),
  publicKey: z.string(),
  instanceId: z.string(),
});
export type DeviceKeyResponse = z.infer<typeof DeviceKeyResponseSchema>;

export const TicketRequestSchema = z.strictObject({
  scope: z.enum(["view-media", "call-live", "browser-live"]),
});
export type TicketRequest = z.infer<typeof TicketRequestSchema>;

export const DeviceRevokeRequestSchema = z.strictObject({
  id: z.string().optional(),
});
export type DeviceRevokeRequest = z.infer<typeof DeviceRevokeRequestSchema>;

export const DeviceRevokeResponseSchema = z.looseObject({
  ok: z.boolean(),
});
export type DeviceRevokeResponse = z.infer<typeof DeviceRevokeResponseSchema>;

export const NotifyInfoResponseSchema = z.looseObject({
  publicKey: z.string(),
  instanceId: z.string(),
  relay: z.string(),
});
export type NotifyInfoResponse = z.infer<typeof NotifyInfoResponseSchema>;

export const NotifyRegisterRequestSchema = z.strictObject({
  token: z.string().optional(),
  key: z.string().optional(),
});
export type NotifyRegisterRequest = z.infer<typeof NotifyRegisterRequestSchema>;

export const NotifyRegisterResponseSchema = DeviceKeyResponseSchema;
export type NotifyRegisterResponse = DeviceKeyResponse;

export const InstanceNameRequestSchema = z.strictObject({
  name: z.string(),
});
export type InstanceNameRequest = z.infer<typeof InstanceNameRequestSchema>;

export const InstanceNameResponseSchema = z.looseObject({
  name: z.string(),
});
export type InstanceNameResponse = z.infer<typeof InstanceNameResponseSchema>;
