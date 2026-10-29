import { IconApps, IconPlus, IconX } from "@tabler/icons-preact";
import { h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Button } from "../../src-bex/ui/controls";
import {
  normalizeIgnoredApps,
  type DesktopSurfaceSettings,
} from "../shared/desktop-settings";
import "./DesktopIgnoredApps.css";

interface DesktopIgnoredAppsProps {
  apps: string[];
  onUpdated?: (settings: DesktopSurfaceSettings) => void;
}

export default function DesktopIgnoredApps(props: DesktopIgnoredAppsProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [icons, setIcons] = useState<Record<string, string>>({});
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setIcons({});
    void Promise.all(
      props.apps.map(async (executable) => {
        const icon = await window.clipboardDesktop
          .getIgnoredAppIcon(executable)
          .catch(() => null);
        return [executable, icon] as const;
      }),
    ).then((results) => {
      if (!active) return;
      setIcons(
        Object.fromEntries(
          results.filter(
            (entry): entry is readonly [string, string] => entry[1] !== null,
          ),
        ),
      );
    });
    return () => {
      active = false;
    };
  }, [props.apps]);

  async function save(apps: string[]): Promise<void> {
    const settings = await window.clipboardDesktop.updateDesktopSettings({
      ignoredApps: apps,
    });
    if (mounted.current) propsRef.current.onUpdated?.(settings);
  }

  async function pick(): Promise<void> {
    if (busyRef.current || propsRef.current.apps.length >= 100) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const executable = await window.clipboardDesktop.pickIgnoredAppExecutable();
      if (executable === null) return;
      const previous = propsRef.current.apps;
      const apps = normalizeIgnoredApps([...previous, executable]);
      if (!apps) throw new Error("INVALID_EXECUTABLE");
      if (apps.length !== previous.length) await save(apps);
    } catch {
      setError("Impossibile aggiornare le app ignorate.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function remove(executable: string): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await save(propsRef.current.apps.filter((app) => app !== executable));
    } catch {
      setError("Impossibile aggiornare le app ignorate.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <section class="desktop-ignored-apps" aria-labelledby="settings-ignored-apps">
      <h2 id="settings-ignored-apps">App ignorate</h2>
      <p class="settings-help">
        Gli appunti copiati da queste applicazioni non vengono salvati nella cronologia.
      </p>
      {props.apps.length > 0 ? (
        <ul class="ignored-apps">
          {props.apps.map((executable) => {
            const name = executable.split(/[\\/]/).pop();
            return (
              <li key={executable}>
                {icons[executable] ? (
                  <img src={icons[executable]} width="32" height="32" alt="" />
                ) : (
                  <IconApps size={32} stroke={1.75} aria-hidden="true" />
                )}
                <div class="ignored-app-label">
                  <strong>{name}</strong>
                  <span>{executable}</span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  className="ignored-app-remove"
                  disabled={busy}
                  aria-label={`Rimuovi ${name}`}
                  onClick={() => void remove(executable)}
                >
                  <IconX size={20} stroke={1.75} aria-hidden="true" />
                </Button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p class="settings-help">Nessuna app ignorata.</p>
      )}
      <Button
        type="button"
        variant="outline"
        data-testid="pick-ignored-app"
        disabled={busy || props.apps.length >= 100}
        loading={busy}
        onClick={() => void pick()}
      >
        <IconPlus size={18} stroke={1.75} aria-hidden="true" />
        Scegli eseguibile
      </Button>
      {props.apps.length >= 100 && (
        <p class="settings-help">Hai raggiunto il limite di 100 app ignorate.</p>
      )}
      {error && <p class="settings-error" role="alert">{error}</p>}
    </section>
  );
}
