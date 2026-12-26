import { InstanceProfile } from "./profile/InstanceProfile";
import { SessionProfile } from "./profile/SessionProfile";
import { useAppStore } from "../store/app";

export function ProfileScreen() {
  const activeId = useAppStore((state) => state.activeId);
  const session = useAppStore((state) => state.view === "session");
  return session ? <SessionProfile /> : <InstanceProfile key={activeId} />;
}
