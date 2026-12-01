export type WorkspaceLocation = 'explorer' | 'sidebar';

export const WORKSPACE_VIEW_IDS: Record<WorkspaceLocation, string> = {
  explorer: 'kaggleConnector.workspace',
  sidebar: 'kaggleConnector.connection'
};

export function normalizeWorkspaceLocation(value: unknown): WorkspaceLocation {
  return value === 'sidebar' ? 'sidebar' : 'explorer';
}

export function workspaceViewIdForLocation(location: WorkspaceLocation): string {
  return WORKSPACE_VIEW_IDS[location];
}
