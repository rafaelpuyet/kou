export const SECTIONS = ["appearance", "agent", "permissions", "voice", "memory", "usage", "vault", "remote", "server"] as const;
export type SectionId = (typeof SECTIONS)[number];
