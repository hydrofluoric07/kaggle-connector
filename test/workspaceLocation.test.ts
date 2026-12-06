import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  normalizeWorkspaceLocation,
  WORKSPACE_VIEW_IDS,
  workspaceViewIdForLocation
} from '../src/core/workspaceLocation';

test('normalizeWorkspaceLocation accepts explorer and defaults everything else to sidebar', () => {
  assert.equal(normalizeWorkspaceLocation('sidebar'), 'sidebar');
  assert.equal(normalizeWorkspaceLocation('explorer'), 'explorer');
  assert.equal(normalizeWorkspaceLocation(''), 'sidebar');
  assert.equal(normalizeWorkspaceLocation(undefined), 'sidebar');
  assert.equal(normalizeWorkspaceLocation(null), 'sidebar');
  assert.equal(normalizeWorkspaceLocation('unknown'), 'sidebar');
  assert.equal(normalizeWorkspaceLocation(123), 'sidebar');
});

test('workspaceViewIdForLocation maps each location to its distinct VS Code view id', () => {
  assert.equal(workspaceViewIdForLocation('explorer'), WORKSPACE_VIEW_IDS.explorer);
  assert.equal(workspaceViewIdForLocation('sidebar'), WORKSPACE_VIEW_IDS.sidebar);
  assert.equal(WORKSPACE_VIEW_IDS.explorer, 'kaggleConnector.workspace');
  assert.equal(WORKSPACE_VIEW_IDS.sidebar, 'kaggleConnector.connection');
  assert.notEqual(WORKSPACE_VIEW_IDS.explorer, WORKSPACE_VIEW_IDS.sidebar);
});
