import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

import type { HostSummary } from '@sett/shared';

import { useHosts } from './api/queries';

/**
 * The machine the workload pages are showing. One choice for the whole app,
 * kept across reloads, so Apps, Stacks and Game servers agree with the switcher
 * in the sidebar instead of each guessing "the first host".
 */
type HostContextValue = {
  hosts: HostSummary[];
  selected: HostSummary | null;
  /** The machine Sett runs on; stacks and game servers live there. */
  localHost: HostSummary | null;
  selectedId: string | null;
  select: (hostId: string) => void;
  isLoading: boolean;
};

const HostContext = createContext<HostContextValue | null>(null);
const STORAGE_KEY = 'sett.selectedHost';

export function HostProvider({ children }: { children: ReactNode }) {
  const hosts = useHosts(5000);
  const [storedId, setStoredId] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : window.localStorage.getItem(STORAGE_KEY),
  );
  const list = hosts.data ?? [];
  const local = list.find((host) => host.kind === 'local') ?? list[0] ?? null;
  const selected = list.find((host) => host.id === storedId) ?? local;

  const value = useMemo<HostContextValue>(
    () => ({
      hosts: list,
      selected,
      localHost: local,
      selectedId: selected?.id ?? null,
      select: (hostId: string) => {
        setStoredId(hostId);
        if (typeof window !== 'undefined') window.localStorage.setItem(STORAGE_KEY, hostId);
      },
      isLoading: hosts.isLoading,
    }),
    [hosts.data, hosts.isLoading, local, selected, storedId],
  );

  return <HostContext.Provider value={value}>{children}</HostContext.Provider>;
}

export function useSelectedHost(): HostContextValue {
  const value = useContext(HostContext);
  if (value === null) {
    throw new Error('useSelectedHost needs a HostProvider');
  }
  return value;
}
