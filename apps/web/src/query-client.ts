import { QueryClient } from '@tanstack/react-query';

/** One client for the app; polling intervals live on the queries themselves. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});
