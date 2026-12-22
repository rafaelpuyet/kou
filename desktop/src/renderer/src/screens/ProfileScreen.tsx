import { InstanceProfile } from "./profile/InstanceProfile";
import { useAppStore } from "../store/app";

export function ProfileScreen() {
  const activeId = useAppStore((state) => state.activeId);
  return <InstanceProfile key={activeId} />;
}
