import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  normalizeWorkspaceLocation,
  WORKSPACE_VIEW_IDS,
  workspaceViewIdForLocation
} from '../src/core/workspaceLocation';

test('normalizeWorkspaceLocation accepts sidebar and defaults everything else to explorer', () => {
  assert.equal(normalizeWorkspaceLocation('sidebar'), 'sidebar');
  assert.equal(normalizeWorkspaceLocation('explorer'), 'explorer');
  assert.equal(normalizeWorkspaceLocation(''), 'explorer');
  assert.equal(normalizeWorkspaceLocation(undefined), 'explorer');
  assert.equal(normalizeWorkspaceLocation(null), 'explorer');
  assert.equal(normalizeWorkspaceLocation('unknown'), 'explorer');
  assert.equal(normalizeWorkspaceLocation(123), 'explorer');
});

test('workspaceViewIdForLocation maps each location to its distinct VS Code view id', () => {
  assert.equal(workspaceViewIdForLocation('explorer'), WORKSPACE_VIEW_IDS.explorer);
  assert.equal(workspaceViewIdForLocation('sidebar'), WORKSPACE_VIEW_IDS.sidebar);
  assert.equal(WORKSPACE_VIEW_IDS.explorer, 'kaggleConnector.workspace');
  assert.equal(WORKSPACE_VIEW_IDS.sidebar, 'kaggleConnector.connection');
  assert.notEqual(WORKSPACE_VIEW_IDS.explorer, WORKSPACE_VIEW_IDS.sidebar);
});
