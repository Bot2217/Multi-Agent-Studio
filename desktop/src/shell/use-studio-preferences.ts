import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveEngine, Preferences } from "./live-engine";

export function useStudioPreferences(
  engine: LiveEngine | undefined,
  online: boolean,
) {
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const [keys, setKeys] = useState<Record<string, boolean> | null>(null);
  const [failed, setFailed] = useState(false);
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  const readId = useRef(0);

  const reload = useCallback(async () => {
    if (!engine) return;
    const id = ++readId.current;
    const [settings, providers] = await Promise.allSettled([
      engine.preferences(),
      engine.providerKeys(),
    ]);
    if (id !== readId.current) return;
    if (settings.status === "fulfilled") setPreferences(settings.value);
    if (providers.status === "fulfilled") setKeys(providers.value);
    setFailed(
      settings.status === "rejected" || providers.status === "rejected",
    );
  }, [engine]);

  useEffect(() => {
    if (online) void reload();
    return () => {
      readId.current += 1;
    };
  }, [online, reload]);

  async function save(changes: Partial<Preferences>): Promise<boolean> {
    if (!engine) return false;
    const write = writes.current.then(() => engine.savePreferences(changes));
    writes.current = write.catch(() => {});
    try {
      setPreferences(await write);
      return true;
    } catch {
      setFailed(true);
      return false;
    }
  }

  function updateKey(name: string, present: boolean) {
    setKeys((current) => ({ ...current, [name]: present }));
  }

  return { preferences, keys, failed, reload, save, updateKey };
}
