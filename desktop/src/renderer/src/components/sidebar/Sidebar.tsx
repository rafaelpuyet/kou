import { SidebarAside } from "./parts/SidebarAside";
import { SidebarDialog } from "./parts/SidebarDialog";
import { SidebarMenus } from "./parts/SidebarMenus";
import { useSidebar } from "./parts/useSidebar";

export function Sidebar({
  compact = false,
  onCompact,
}: {
  compact?: boolean;
  onCompact?: (value: boolean) => void;
} = {}) {
  const state = useSidebar({ compact, onCompact });

  return (
    <>
      <SidebarAside {...state} />
      <SidebarMenus {...state} />
      <SidebarDialog {...state} />
    </>
  );
}
