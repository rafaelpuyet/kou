import type { KouBridge } from "../../shared/types";

declare global {
  interface Window {
    kou: KouBridge;
  }
}

declare module "*.ico?asset" {
  const src: string;
  export default src;
}
