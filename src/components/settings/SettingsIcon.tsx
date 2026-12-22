import { IconAlignLeft, IconPhoto, IconLink, IconCode, IconCategory, IconClock, IconBookmark, IconArrowsShuffle, IconArrowUp, IconArrowDown, IconKeyboard, IconLayoutGrid, IconDeviceDesktop, IconSettings } from "@tabler/icons-preact";

const icons = {
  text_fields: IconAlignLeft, notes: IconAlignLeft, text_snippet: IconAlignLeft,
  image: IconPhoto, photo: IconPhoto, link: IconLink, code: IconCode,
  category: IconCategory, label: IconCategory, folder: IconCategory,
  history: IconClock, schedule: IconClock, access_time: IconClock,
  bookmark: IconBookmark, push_pin: IconBookmark, shuffle: IconArrowsShuffle,
  arrow_upward: IconArrowUp, arrow_downward: IconArrowDown,
  keyboard: IconKeyboard, dashboard: IconLayoutGrid, view_module: IconLayoutGrid,
  desktop_windows: IconDeviceDesktop, monitor: IconDeviceDesktop,
};

export default function SettingsIcon({ name }: { name: string }) {
  const Icon = icons[name as keyof typeof icons] ?? IconSettings;
  return <Icon size={18} stroke={1.75} aria-hidden="true" />;
}
