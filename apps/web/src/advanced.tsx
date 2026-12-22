import { createContext, useContext, useState, type ReactNode } from 'react';

/**
 * "Show advanced details" is a view switch, never a permission switch: it
 * hides YAML, image names, ids and the shell tab from someone who does not
 * need them. Kept in the browser so one person's choice does not follow
 * another's.
 */

const KEY = 'hearth.advanced';

type AdvancedValue = { advanced: boolean; setAdvanced: (value: boolean) => void };

const AdvancedContext = createContext<AdvancedValue>({
  advanced: false,
  setAdvanced: () => undefined,
});

function stored(): boolean {
  try {
    return window.localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function AdvancedProvider({ children }: { children: ReactNode }) {
  const [advanced, setAdvancedState] = useState(stored);
  const setAdvanced = (value: boolean): void => {
    setAdvancedState(value);
    try {
      window.localStorage.setItem(KEY, value ? '1' : '0');
    } catch {
      // A browser with storage turned off still keeps the choice for this page.
    }
  };
  return (
    <AdvancedContext.Provider value={{ advanced, setAdvanced }}>
      {children}
    </AdvancedContext.Provider>
  );
}

export function useAdvanced(): AdvancedValue {
  return useContext(AdvancedContext);
}
