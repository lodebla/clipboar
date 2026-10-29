import IndexPage from "./pages/IndexPage";
import SettingsPage from "./pages/SettingsPage";
import ErrorNotFound from "./pages/ErrorNotFound";
import { useHashView } from "./router";

export default function App() {
  const view = useHashView();
  if (view === "/settings") return <SettingsPage />;
  return view === "/" ? <IndexPage /> : <ErrorNotFound />;
}
