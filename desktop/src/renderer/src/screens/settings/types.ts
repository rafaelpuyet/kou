export const SECTIONS = ["appearance", "desktop", "agent", "permissions", "voice", "memory", "usage", "vault", "remote", "server"] as const;
export type SectionId = (typeof SECTIONS)[number];
