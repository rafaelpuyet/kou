import { z } from "zod";

export const TunnelStatusSchema = z.looseObject({
  available: z.boolean(),
  enabled: z.boolean(),
  url: z.string().nullable(),
  code: z.string().nullable(),
  expiresAt: z.number().nullable(),
});
export type TunnelStatus = z.infer<typeof TunnelStatusSchema>;

export const TunnelPatchSchema = z.strictObject({
  enabled: z.boolean(),
});
export type TunnelPatch = z.infer<typeof TunnelPatchSchema>;
