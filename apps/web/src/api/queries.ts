import type {
  AppDetail,
  AppSummary,
  AuthMe,
  BackupSettingsRequest,
  CreateBackupResponse,
  CreateGameRequest,
  CreateGameResponse,
  CreateStackRequest,
  CreateStackResponse,
  DeleteGameRequest,
  GameActionResponse,
  GameCommandResponse,
  GameDetail,
  GameSummary,
  HostDetail,
  HostNow,
  HostSummary,
  Job,
  PairingRequest,
  PairingResponse,
  PlayerCount,
  RestoreBackupResponse,
  SetupStatus,
  StackActionResponse,
  StackDetail,
  StackLogs,
  StackSummary,
  TemplateSummary,
  ActiveAlert,
  AlertRule,
  AlertRuleRequest,
  ChangePasswordRequest,
  CreateMonitorRequest,
  CreateNotificationRequest,
  EventEntry,
  ImageCheck,
  Monitor,
  MonitorEvent,
  MetricSeries,
  Notification,
  NotificationDelivery,
  Rollback,
  UpdateMonitorRequest,
  UpdateNotificationRequest,
  UpdateGameLimitsRequest,
  UpdateHostRequest,
  UpdateStackRequest,
} from '@sett/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from './client';

export function useSetupStatus() {
  return useQuery({
    queryKey: ['setup-status'],
    queryFn: () => apiGet<SetupStatus>('/setup/status'),
  });
}

export function useMe() {
  return useQuery({
    queryKey: ['me'],
    queryFn: () => apiGet<AuthMe>('/auth/me'),
    retry: false,
    staleTime: 30_000,
  });
}

export function useHosts(refetchMs: number | false = false) {
  return useQuery({
    queryKey: ['hosts'],
    queryFn: () => apiGet<HostSummary[]>('/hosts'),
    staleTime: 30_000,
    refetchInterval: refetchMs,
  });
}

export function useHost(hostId: string) {
  return useQuery({
    queryKey: ['host', hostId],
    queryFn: () => apiGet<HostDetail>(`/hosts/${hostId}`),
    refetchInterval: 5000,
  });
}

export function useCreatePairing() {
  return useMutation({
    mutationFn: (input: PairingRequest) => apiPost<PairingResponse>('/hosts/pairing', input),
  });
}

export function useUpdateHost(hostId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateHostRequest) => apiPatch<HostDetail>(`/hosts/${hostId}`, input),
    onSuccess: (host) => {
      queryClient.setQueryData(['host', hostId], host);
      void queryClient.invalidateQueries({ queryKey: ['hosts'] });
    },
  });
}

export function useRemoveHost() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ hostId, force }: { hostId: string; force?: boolean }) =>
      apiDelete<void>(`/hosts/${hostId}${force ? '?force=1' : ''}`),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['hosts'] });
      queryClient.removeQueries({ queryKey: ['host', variables.hostId] });
    },
  });
}

/** The dashboard's opening numbers. Live readings arrive on the event bus. */
export function useHostNow(hostId: string | null) {
  return useQuery({
    queryKey: ['host-now', hostId],
    enabled: hostId !== null,
    queryFn: () => apiGet<HostNow>(`/hosts/${hostId}/metrics/now`),
  });
}

export function useApps(hostId: string | null, stats = false) {
  return useQuery({
    queryKey: ['apps', hostId, stats],
    enabled: hostId !== null,
    queryFn: () => apiGet<AppSummary[]>(`/hosts/${hostId}/apps${stats ? '?stats=1' : ''}`),
    refetchInterval: 10_000,
  });
}

export function useApp(appId: string) {
  return useQuery({
    queryKey: ['app', appId],
    queryFn: () => apiGet<AppDetail>(`/apps/${appId}`),
    refetchInterval: 5000,
  });
}

/**
 * One action shape for the table and the app page: call, then refresh both
 * views. A failed action surfaces its sentence; nothing is retried blindly.
 */
export function useAppAction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ appId, action }: { appId: string; action: string }) =>
      apiPost(`/apps/${appId}/${action}`, { timeoutSeconds: 10 }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
      void queryClient.invalidateQueries({ queryKey: ['app'] });
    },
  });
}

export function useRemoveApp() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ appId, force }: { appId: string; force: boolean }) =>
      apiDelete(`/apps/${appId}`, { force }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
  });
}

export function useStacks(hostId: string | null) {
  return useQuery({
    queryKey: ['stacks', hostId],
    enabled: hostId !== null,
    queryFn: () => apiGet<StackSummary[]>(`/hosts/${hostId}/stacks`),
  });
}

export function useStack(stackId: string) {
  return useQuery({
    queryKey: ['stack', stackId],
    queryFn: () => apiGet<StackDetail>(`/stacks/${stackId}`),
  });
}

export function useStackLogs(stackId: string, live: boolean) {
  return useQuery({
    queryKey: ['stack-logs', stackId],
    queryFn: () => apiGet<StackLogs>(`/stacks/${stackId}/logs?tail=500`),
    refetchInterval: live ? 3000 : false,
  });
}

export function useJob(jobId: string | null) {
  return useQuery({
    queryKey: ['job', jobId],
    enabled: jobId !== null,
    queryFn: () => apiGet<Job>(`/jobs/${jobId}`),
    refetchInterval: (query) => (query.state.data?.state === 'running' ? 1000 : false),
  });
}

export function useCreateStack() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ hostId, input }: { hostId: string; input: CreateStackRequest }) =>
      apiPost<CreateStackResponse>(`/hosts/${hostId}/stacks`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['stacks'] });
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
  });
}

export function useUpdateStack() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ stackId, input }: { stackId: string; input: UpdateStackRequest }) =>
      apiPut<StackDetail>(`/stacks/${stackId}`, input),
    onSuccess: (stack) => {
      queryClient.setQueryData(['stack', stack.id], stack);
      void queryClient.invalidateQueries({ queryKey: ['stacks'] });
    },
  });
}

export function useStackAction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      stackId,
      action,
      confirm,
    }: {
      stackId: string;
      action: string;
      confirm?: boolean;
    }) =>
      apiPost<StackActionResponse>(
        `/stacks/${stackId}/${action}`,
        confirm ? { confirm: true } : undefined,
      ),
    onSettled: (_data, _error, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['stack', variables.stackId] });
      void queryClient.invalidateQueries({ queryKey: ['stacks'] });
      void queryClient.invalidateQueries({ queryKey: ['stack-logs', variables.stackId] });
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
  });
}

export function useAdoptStack() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ stackId }: { stackId: string }) =>
      apiPost<StackDetail>(`/stacks/${stackId}/adopt`),
    onSuccess: (stack) => {
      queryClient.setQueryData(['stack', stack.id], stack);
      void queryClient.invalidateQueries({ queryKey: ['stacks'] });
    },
  });
}

export function useDeleteStack() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      stackId,
      deleteFiles,
      eraseFiles,
    }: {
      stackId: string;
      deleteFiles: boolean;
      eraseFiles?: boolean;
    }) => apiDelete<void>(`/stacks/${stackId}`, { confirm: true, deleteFiles, eraseFiles }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['stacks'] });
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
  });
}

export function useGameTemplates() {
  return useQuery({
    queryKey: ['game-templates'],
    queryFn: () => apiGet<TemplateSummary[]>('/games/templates'),
    staleTime: 60_000,
  });
}

export function useGames(hostId: string | null) {
  return useQuery({
    queryKey: ['games', hostId],
    enabled: hostId !== null,
    queryFn: () => apiGet<GameSummary[]>(`/hosts/${hostId}/games`),
    refetchInterval: 10_000,
  });
}

export function useGame(gameId: string) {
  return useQuery({
    queryKey: ['game', gameId],
    queryFn: () => apiGet<GameDetail>(`/games/${gameId}`),
    refetchInterval: 5000,
  });
}

export function useCreateGame() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ hostId, input }: { hostId: string; input: CreateGameRequest }) =>
      apiPost<CreateGameResponse>(`/hosts/${hostId}/games`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['games'] });
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
  });
}

export function useGameAction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ gameId, action }: { gameId: string; action: string }) =>
      apiPost<GameActionResponse>(`/games/${gameId}/${action}`),
    onSettled: (_data, _error, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['game', variables.gameId] });
      void queryClient.invalidateQueries({ queryKey: ['games'] });
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
  });
}

export function useSendGameCommand(gameId: string) {
  return useMutation({
    mutationFn: (command: string) =>
      apiPost<GameCommandResponse>(`/games/${gameId}/command`, { command }),
  });
}

export function useSetGameLimits(gameId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateGameLimitsRequest) =>
      apiPost<GameActionResponse>(`/games/${gameId}/limits`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['game', gameId] });
      void queryClient.invalidateQueries({ queryKey: ['games'] });
    },
  });
}

export function useDeleteGame() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ gameId, input }: { gameId: string; input: DeleteGameRequest }) =>
      apiDelete<void>(`/games/${gameId}`, input),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['games'] });
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
  });
}

export function useGamePlayers(gameId: string) {
  return useQuery({
    queryKey: ['game-players', gameId],
    queryFn: () => apiGet<PlayerCount>(`/games/${gameId}/players`),
    refetchInterval: 30_000,
  });
}

export function useCreateGameBackup(gameId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<CreateBackupResponse>(`/games/${gameId}/backups`),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['game', gameId] });
    },
  });
}

export function useRestoreGameBackup(gameId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (backupId: string) =>
      apiPost<RestoreBackupResponse>(`/games/${gameId}/backups/${backupId}/restore`, {
        confirm: true,
      }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['game', gameId] });
      void queryClient.invalidateQueries({ queryKey: ['games'] });
    },
  });
}

export function useDeleteGameBackup(gameId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (backupId: string) => apiDelete<void>(`/games/${gameId}/backups/${backupId}`),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['game', gameId] });
    },
  });
}

export function useSetGameBackupSettings(gameId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: BackupSettingsRequest) =>
      apiPatch<GameDetail>(`/games/${gameId}/backup-settings`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['game', gameId] });
    },
  });
}

// ---- M7: monitors, alerts, notifications, updates, activity ----

export function useChangePassword() {
  return useMutation({
    mutationFn: (input: ChangePasswordRequest) =>
      apiPatch<{ ok: boolean }>('/auth/password', input),
  });
}

export function useHostSeries(hostId: string | null, range: '1h' | '24h' | '7d' | '30d') {
  return useQuery({
    queryKey: ['host-series', hostId, range],
    queryFn: () => apiGet<MetricSeries>(`/hosts/${hostId}/metrics?range=${range}`),
    enabled: hostId !== null,
    refetchInterval: 30_000,
  });
}

export function useMonitors() {
  return useQuery({
    queryKey: ['monitors'],
    queryFn: () => apiGet<Monitor[]>('/monitors'),
    refetchInterval: 10_000,
  });
}

export function useCreateMonitor() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateMonitorRequest) => apiPost<Monitor>('/monitors', input),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['monitors'] }),
  });
}

export function useUpdateMonitor() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: UpdateMonitorRequest }) =>
      apiPut<Monitor>(`/monitors/${id}`, input),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['monitors'] }),
  });
}

export function useDeleteMonitor() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiDelete<void>(`/monitors/${id}`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['monitors'] }),
  });
}

export function useCheckMonitor() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiPost<{ ok: boolean }>(`/monitors/${id}/check`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['monitors'] }),
  });
}

export function useMonitorEvents(id: string | null, range = '24h') {
  return useQuery({
    queryKey: ['monitor-events', id, range],
    enabled: id !== null,
    queryFn: () => apiGet<MonitorEvent[]>(`/monitors/${id}/events?range=${range}`),
  });
}

export function useAlertRules() {
  return useQuery({
    queryKey: ['alert-rules'],
    queryFn: () => apiGet<AlertRule[]>('/alert-rules'),
  });
}

export function useCreateAlertRule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AlertRuleRequest) => apiPost<AlertRule>('/alert-rules', input),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['alert-rules'] }),
  });
}

export function useUpdateAlertRule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<AlertRuleRequest> }) =>
      apiPut<AlertRule>(`/alert-rules/${id}`, input),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['alert-rules'] }),
  });
}

export function useDeleteAlertRule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiDelete<void>(`/alert-rules/${id}`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['alert-rules'] }),
  });
}

export function useActiveAlerts() {
  return useQuery({
    queryKey: ['alerts-active'],
    queryFn: () => apiGet<ActiveAlert[]>('/alerts/active'),
    refetchInterval: 15_000,
  });
}

export function useNotifications(enabled = true) {
  return useQuery({
    queryKey: ['notifications'],
    enabled,
    queryFn: () => apiGet<Notification[]>('/notifications'),
  });
}

export function useCreateNotification() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateNotificationRequest) =>
      apiPost<Notification>('/notifications', input),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });
}

export function useUpdateNotification() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: UpdateNotificationRequest }) =>
      apiPut<Notification>(`/notifications/${id}`, input),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });
}

export function useDeleteNotification() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiDelete<void>(`/notifications/${id}`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });
}

export function useTestNotification() {
  return useMutation({
    mutationFn: (id: string) => apiPost<NotificationDelivery>(`/notifications/${id}/test`),
  });
}

export function useUpdates() {
  return useQuery({
    queryKey: ['updates'],
    queryFn: () => apiGet<{ count: number; images: ImageCheck[]; all: ImageCheck[] }>('/updates'),
    refetchInterval: 60_000,
  });
}

export function useCheckStackUpdates() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (stackId: string) =>
      apiPost<{ images: ImageCheck[] }>(`/stacks/${stackId}/check-updates`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['updates'] }),
  });
}

export function useStackRollbacks(stackId: string) {
  return useQuery({
    queryKey: ['stack-rollbacks', stackId],
    queryFn: () => apiGet<Rollback[]>(`/stacks/${stackId}/rollbacks`),
  });
}

export function useRollbackStack(stackId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<{ jobId: string }>(`/stacks/${stackId}/rollback`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['stack-rollbacks', stackId] });
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
  });
}

export function useUpdateApp() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (appId: string) => apiPost<{ jobId: string }>(`/apps/${appId}/update`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['apps'] }),
  });
}

export function useEvents(limit = 20) {
  return useQuery({
    queryKey: ['events', limit],
    queryFn: () => apiGet<{ events: EventEntry[]; next: number | null }>(`/events?limit=${limit}`),
    refetchInterval: 30_000,
  });
}
