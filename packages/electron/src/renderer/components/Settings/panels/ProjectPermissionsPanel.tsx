/**
 * Project Permissions Panel
 *
 * Manages agent permissions for a workspace including trust status,
 * permission mode, allowed patterns, directories, and URL patterns.
 *
 * Uses Jotai atom family for workspace-scoped state that stays in sync
 * with TrustIndicator and other consumers.
 */

import React, { useEffect, useMemo, useState, useCallback } from 'react';
import { useAtom } from 'jotai';
import { usePostHog } from 'posthog-js/react';
import {
  workspacePermissionsAtomFamily,
  loadWorkspacePermissions,
  type PermissionMode,
  type CrossProjectSessionAccess,
  type CrossProjectSessionScopeMode,
  type WorkspaceRootGroupInfo,
} from '../../../store/atoms/appSettings';
import {
  PROJECT_TRUST_CHOICE_DESCRIPTIONS,
  PROJECT_TRUST_CHOICE_LABELS,
  getProjectTrustChoice,
} from '../../ProjectTrustToast/projectTrustChoices';

interface ProjectPermissionsPanelProps {
  workspacePath: string;
  workspaceName: string;
}

export const ProjectPermissionsPanel: React.FC<ProjectPermissionsPanelProps> = ({
  workspacePath,
  workspaceName,
}) => {
  const posthog = usePostHog();

  // Get the atom for this workspace
  const permissionsAtom = useMemo(
    () => workspacePermissionsAtomFamily(workspacePath),
    [workspacePath]
  );
  const [permissionsState, setPermissionsState] = useAtom(permissionsAtom);

  // Local UI state
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isAddingDirectory, setIsAddingDirectory] = useState(false);
  const [isAddingUrl, setIsAddingUrl] = useState(false);
  const [newUrlPattern, setNewUrlPattern] = useState('');
  const [newUrlDescription, setNewUrlDescription] = useState('');
  const [isProjectPickerOpen, setIsProjectPickerOpen] = useState(false);
  const [knownProjects, setKnownProjects] = useState<Array<{ path: string; name: string }>>([]);
  const [projectSearchFilter, setProjectSearchFilter] = useState('');
  const [draftAllowedWorkspaces, setDraftAllowedWorkspaces] = useState<Set<string>>(new Set());
  const [draftAllowedRoots, setDraftAllowedRoots] = useState<Set<string>>(new Set());

  // Extract permissions from state
  const { loading, error: loadError } = permissionsState;
  const permissions = permissionsState;

  // Load permissions on mount or workspace change
  const loadPermissions = useCallback(async () => {
    if (!workspacePath) return;
    setError(null);
    const state = await loadWorkspacePermissions(workspacePath);
    setPermissionsState(state);
    if (state.error) {
      setError(state.error);
    }
  }, [workspacePath, setPermissionsState]);

  useEffect(() => {
    loadPermissions();
  }, [loadPermissions]);

  useEffect(() => {
    const unsubscribe = window.electronAPI?.on?.('permissions:isolation-settings-changed', () => {
      void loadPermissions();
    });
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [loadPermissions]);

  // Track screen open
  useEffect(() => {
    if (!loading && permissions.permissionMode !== undefined) {
      posthog?.capture('agent_permissions_opened', {
        isTrusted: permissions.permissionMode !== null,
        permissionMode: permissions.permissionMode,
        allowedPatternsCount: permissions.allowedPatterns.length,
        additionalDirectoriesCount: permissions.additionalDirectories.length,
      });
    }
  }, [permissions, loading, posthog]);

  const handleTrustWorkspace = async () => {
    try {
      await window.electronAPI.invoke('permissions:trustWorkspace', workspacePath);
      await loadPermissions();
      setSuccess('Workspace trusted for agent operations');
      posthog?.capture('permission_setting_changed', { action: 'trust_workspace' });
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to trust workspace:', err);
      setError(err instanceof Error ? err.message : 'Failed to trust workspace');
    }
  };

  const handleRevokeWorkspaceTrust = async () => {
    try {
      await window.electronAPI.invoke('permissions:revokeWorkspaceTrust', workspacePath);
      await loadPermissions();
      setSuccess('Workspace trust revoked');
      posthog?.capture('permission_setting_changed', { action: 'revoke_trust' });
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to revoke workspace trust:', err);
      setError(err instanceof Error ? err.message : 'Failed to revoke workspace trust');
    }
  };

  const handlePermissionModeChange = async (mode: PermissionMode) => {
    try {
      await window.electronAPI.invoke('permissions:setPermissionMode', workspacePath, mode);
      await loadPermissions();
      posthog?.capture('permission_setting_changed', { action: 'change_mode', mode });
    } catch (err) {
      console.error('Failed to set permission mode:', err);
      setError(err instanceof Error ? err.message : 'Failed to set permission mode');
    }
  };

  const handleAllowAllUsesClassifierChange = async (enabled: boolean) => {
    try {
      await window.electronAPI.invoke('permissions:setAllowAllUsesClassifier', workspacePath, enabled);
      await loadPermissions();
      posthog?.capture('permission_setting_changed', { action: 'toggle_allow_all_classifier', enabled });
    } catch (err) {
      console.error('Failed to set agent verification option:', err);
      setError(err instanceof Error ? err.message : 'Failed to update classifier option');
    }
  };

  const handleRemovePattern = async (pattern: string, type: 'allowed' | 'denied') => {
    try {
      await window.electronAPI.invoke('permissions:removePattern', workspacePath, pattern);
      await loadPermissions();
      setSuccess(`Pattern removed`);
      posthog?.capture('permission_setting_changed', { action: 'remove_pattern' });
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to remove pattern:', err);
      setError(err instanceof Error ? err.message : 'Failed to remove pattern');
    }
  };

  const handleResetToDefaults = async () => {
    try {
      await window.electronAPI.invoke('permissions:resetToDefaults', workspacePath);
      await loadPermissions();
      setSuccess('Permissions reset to defaults');
      posthog?.capture('permission_setting_changed', { action: 'reset_to_defaults' });
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to reset permissions:', err);
      setError(err instanceof Error ? err.message : 'Failed to reset permissions');
    }
  };

  const handleAddDirectory = async () => {
    setIsAddingDirectory(true);
    try {
      // Use Electron's dialog to select a directory
      const result = await window.electronAPI.invoke('dialog:openDirectory', {
        title: 'Select Additional Directory',
        buttonLabel: 'Add Directory',
      });

      if (result && result.filePaths && result.filePaths.length > 0) {
        const dirPath = result.filePaths[0];
        await window.electronAPI.invoke('permissions:addAdditionalDirectory', workspacePath, dirPath, false);
        await loadPermissions();
        setSuccess('Directory added');
        posthog?.capture('permission_setting_changed', { action: 'add_directory' });
        setTimeout(() => setSuccess(null), 3000);
      }
    } catch (err) {
      console.error('Failed to add directory:', err);
      setError(err instanceof Error ? err.message : 'Failed to add directory');
    } finally {
      setIsAddingDirectory(false);
    }
  };

  const handleRemoveDirectory = async (dirPath: string) => {
    try {
      await window.electronAPI.invoke('permissions:removeAdditionalDirectory', workspacePath, dirPath);
      await loadPermissions();
      setSuccess('Directory removed');
      posthog?.capture('permission_setting_changed', { action: 'remove_directory' });
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to remove directory:', err);
      setError(err instanceof Error ? err.message : 'Failed to remove directory');
    }
  };

  const handleAddUrlPattern = async () => {
    if (!newUrlPattern.trim()) return;

    try {
      await window.electronAPI.invoke(
        'permissions:addAllowedUrlPattern',
        workspacePath,
        newUrlPattern.trim(),
        newUrlDescription.trim()
      );
      await loadPermissions();
      setNewUrlPattern('');
      setNewUrlDescription('');
      setIsAddingUrl(false);
      setSuccess('URL pattern added');
      posthog?.capture('permission_setting_changed', { action: 'add_url_pattern' });
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to add URL pattern:', err);
      setError(err instanceof Error ? err.message : 'Failed to add URL pattern');
    }
  };

  const handleRemoveUrlPattern = async (pattern: string) => {
    try {
      await window.electronAPI.invoke('permissions:removeAllowedUrlPattern', workspacePath, pattern);
      await loadPermissions();
      setSuccess('URL pattern removed');
      posthog?.capture('permission_setting_changed', { action: 'remove_url_pattern' });
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to remove URL pattern:', err);
      setError(err instanceof Error ? err.message : 'Failed to remove URL pattern');
    }
  };

  const handleAllowAllDomains = async () => {
    try {
      await window.electronAPI.invoke('permissions:allowAllUrls', workspacePath);
      await loadPermissions();
      setSuccess('All domains are now allowed');
      posthog?.capture('permission_setting_changed', { action: 'allow_all_domains' });
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to allow all domains:', err);
      setError(err instanceof Error ? err.message : 'Failed to allow all domains');
    }
  };

  const handleRevokeAllDomains = async () => {
    try {
      await window.electronAPI.invoke('permissions:revokeAllUrlsPermission', workspacePath);
      await loadPermissions();
      setSuccess('All domains permission revoked');
      posthog?.capture('permission_setting_changed', { action: 'revoke_all_domains' });
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to revoke all domains permission:', err);
      setError(err instanceof Error ? err.message : 'Failed to revoke all domains permission');
    }
  };

  const handleToggleDirectoryCommitAllowed = async (dirPath: string, allowed: boolean) => {
    try {
      await window.electronAPI.invoke(
        'permissions:setProjectDirectoryCommitAllowed',
        workspacePath,
        dirPath,
        allowed,
      );
      await loadPermissions();
    } catch (err) {
      console.error('Failed to update directory git commit setting:', err);
      setError(err instanceof Error ? err.message : 'Failed to update directory commit setting');
    }
  };

  const handleAddWorkspaceRootGroupFromProject = async () => {
    try {
      const result = await window.electronAPI.invoke('dialog:openDirectory', {
        title: 'Select Parent Root Group Directory (e.g. ~/src/ChessCom)',
        buttonLabel: 'Add Root Group',
      });
      if (result?.filePaths?.[0]) {
        const dirPath = result.filePaths[0];
        const isolation = (await window.electronAPI.invoke('permissions:getIsolationSettings')) as {
          workspaceRootGroups?: WorkspaceRootGroupInfo[];
        } | null;
        const currentGroups = isolation?.workspaceRootGroups ?? [];
        const nextGroups: WorkspaceRootGroupInfo[] = [
          ...currentGroups.filter((g) => g.path !== dirPath),
          {
            path: dirPath,
            allowFilesystemAccess: true,
            allowGitCommits: true,
            allowCrossProjectSessions: true,
            inheritTrust: true,
          },
        ];
        await window.electronAPI.invoke('permissions:setWorkspaceRootGroups', nextGroups);
        await loadPermissions();
        setSuccess('Workspace Root Group added');
        setTimeout(() => setSuccess(null), 3000);
      }
    } catch (err) {
      console.error('Failed to add Workspace Root Group:', err);
      setError(err instanceof Error ? err.message : 'Failed to add Workspace Root Group');
    }
  };

  const handleCrossProjectModeChange = async (mode: CrossProjectSessionScopeMode) => {
    const current = permissions.crossProjectSessionAccess ?? {
      mode: 'inherit',
      allowedWorkspacePaths: [],
      allowedRootPaths: [],
    };
    const next: CrossProjectSessionAccess = {
      ...current,
      mode,
    };
    try {
      await window.electronAPI.invoke(
        'permissions:setProjectCrossProjectSessionAccess',
        workspacePath,
        next,
      );
      await loadPermissions();
      setSuccess('Cross-project session access updated');
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to update cross-project session access:', err);
      setError(err instanceof Error ? err.message : 'Failed to update cross-project session access');
    }
  };

  const handleOpenProjectPicker = async () => {
    const current = permissions.crossProjectSessionAccess ?? {
      mode: 'inherit',
      allowedWorkspacePaths: [],
      allowedRootPaths: [],
    };
    setDraftAllowedWorkspaces(new Set(current.allowedWorkspacePaths ?? []));
    setDraftAllowedRoots(new Set(current.allowedRootPaths ?? []));
    setProjectSearchFilter('');
    setIsProjectPickerOpen(true);
    try {
      const res = (await window.electronAPI.invoke(
        'permissions:listKnownProjects',
        workspacePath,
      )) as { projects?: Array<{ path: string; name: string }> } | null;
      setKnownProjects(res?.projects ?? []);
    } catch (err) {
      console.error('Failed to load known projects:', err);
    }
  };

  const handleAddDraftRootRule = async () => {
    try {
      const result = await window.electronAPI.invoke('dialog:openDirectory', {
        title: 'Select Root Directory for Cross-Project Session Access',
        buttonLabel: 'Add Root Rule',
      });
      if (result?.filePaths?.[0]) {
        const dirPath = result.filePaths[0];
        setDraftAllowedRoots((prev) => new Set([...prev, dirPath]));
      }
    } catch (err) {
      console.error('Failed to add root rule:', err);
    }
  };

  const handleSaveProjectPicker = async () => {
    const currentMode = permissions.crossProjectSessionAccess?.mode ?? 'inherit';
    const next: CrossProjectSessionAccess = {
      mode: currentMode === 'isolated' || currentMode === 'all' ? 'selected' : currentMode,
      allowedWorkspacePaths: Array.from(draftAllowedWorkspaces),
      allowedRootPaths: Array.from(draftAllowedRoots),
    };
    try {
      await window.electronAPI.invoke(
        'permissions:setProjectCrossProjectSessionAccess',
        workspacePath,
        next,
      );
      setIsProjectPickerOpen(false);
      await loadPermissions();
      setSuccess('Cross-project access rules saved');
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      console.error('Failed to save cross-project access rules:', err);
      setError(err instanceof Error ? err.message : 'Failed to save cross-project access rules');
    }
  };

  // Check if "all domains" wildcard is enabled (pattern is '*' which maps to 'WebFetch')
  const isAllDomainsAllowed = permissions?.allowedUrlPatterns?.some(p => p.pattern === 'WebFetch') ?? false;

  if (!workspacePath) {
    return (
      <div className="settings-panel-content flex flex-col p-6">
        <div className="settings-panel-empty text-center py-12 text-[var(--nim-text-muted)]">
          <p>Open a workspace to configure agent permissions.</p>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="settings-panel-content flex flex-col p-6">
        <div className="settings-panel-loading text-center py-12 text-[var(--nim-text-muted)]">Loading permissions...</div>
      </div>
    );
  }

  return (
    <div className="settings-panel-content flex flex-col p-6">
      <div className="settings-panel-header mb-6">
        <h2 className="text-xl font-semibold text-[var(--nim-text)] mb-2">Agent Permissions</h2>
        <p className="text-sm text-[var(--nim-text-muted)] leading-relaxed">
          Manage which commands the AI agent can run in this project.
          Approved patterns are saved to <code className="text-xs bg-[var(--nim-bg-secondary)] px-1 py-0.5 rounded">.claude/settings.local.json</code> and shared with Claude Code CLI.
        </p>
      </div>

      {(error || loadError) && (
        <div className="settings-message error flex items-center gap-2 p-3 mb-4 rounded bg-[var(--nim-error)]/10 text-[var(--nim-error)] text-sm">
          <span className="material-symbols-outlined">error</span>
          <span>{error || loadError}</span>
        </div>
      )}

      {success && (
        <div className="settings-message success flex items-center gap-2 p-3 mb-4 rounded bg-[var(--nim-success)]/10 text-[var(--nim-success)] text-sm">
          <span className="material-symbols-outlined">check_circle</span>
          <span>{success}</span>
        </div>
      )}

      {/* Workspace Trust Section */}
      <div className="permissions-section mb-6">
        <div className="permissions-section-header text-sm font-medium text-[var(--nim-text)] mb-3">
          <span>Workspace Trust</span>
        </div>
        <div className="permissions-trust-card flex items-center justify-between p-4 rounded-lg border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)]">
          <div className="permissions-trust-info flex-1">
            <div className="permissions-trust-status flex items-center gap-2 mb-1">
              {permissions?.permissionMode !== null ? (
                <>
                  <span className="material-symbols-outlined permissions-trust-icon trusted text-[var(--nim-success)]">verified</span>
                  <span className="permissions-trust-label text-sm font-medium text-[var(--nim-text)]">This workspace is trusted</span>
                </>
              ) : (
                <>
                  <span className="material-symbols-outlined permissions-trust-icon untrusted text-[var(--nim-warning)]">gpp_maybe</span>
                  <span className="permissions-trust-label text-sm font-medium text-[var(--nim-text)]">This workspace is not trusted</span>
                </>
              )}
            </div>
            <p className="permissions-trust-description text-xs text-[var(--nim-text-muted)]">
              {permissions?.permissionMode !== null
                ? 'The AI agent can run commands in this workspace.'
                : 'Trust this workspace to allow the AI agent to run commands.'}
            </p>
            {permissions?.trustedAt && (
              <p className="permissions-trust-date text-xs text-[var(--nim-text-faint)] mt-1">
                Trusted on {new Date(permissions.trustedAt).toLocaleDateString()}
              </p>
            )}
          </div>
          <div className="permissions-trust-action">
            {permissions?.permissionMode !== null ? (
              <button
                className="btn-secondary px-3 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] cursor-pointer"
                onClick={handleRevokeWorkspaceTrust}
              >
                Revoke Trust
              </button>
            ) : (
              <button
                className="btn-primary px-3 py-1.5 rounded text-xs font-medium bg-[var(--nim-primary)] text-white hover:bg-[var(--nim-primary-hover)] cursor-pointer"
                onClick={handleTrustWorkspace}
              >
                Trust Workspace
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Permission Mode Section - Only show when trusted */}
      {permissions && permissions.permissionMode !== null && (
        <div className="permissions-section mb-6">
          <div className="permissions-section-header text-sm font-medium text-[var(--nim-text)] mb-3">
            <span>Permission Mode</span>
          </div>
          <div className="permissions-mode-options flex flex-col gap-2">
            <label className={`permissions-mode-option flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
              permissions.permissionMode === 'ask'
                ? 'border-[var(--nim-primary)] bg-[var(--nim-primary)]/5'
                : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] hover:bg-[var(--nim-bg-hover)]'
            }`}>
              <input
                type="radio"
                name="permissionMode"
                value="ask"
                checked={permissions.permissionMode === 'ask'}
                onChange={() => handlePermissionModeChange('ask')}
                className="sr-only"
              />
              <div className="permissions-mode-option-content flex items-start gap-3">
                <span className="material-symbols-outlined text-[var(--nim-text-muted)]">verified_user</span>
                <div className="permissions-mode-option-text flex flex-col gap-0.5">
                  <span className="permissions-mode-option-title text-sm font-medium text-[var(--nim-text)]">Ask every time</span>
                  <span className="permissions-mode-option-description text-xs text-[var(--nim-text-muted)]">
                    {PROJECT_TRUST_CHOICE_DESCRIPTIONS['ask-every-time']}
                  </span>
                </div>
              </div>
            </label>
            <label className={`permissions-mode-option flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
              permissions.permissionMode === 'allow-all'
                ? 'border-[var(--nim-primary)] bg-[var(--nim-primary)]/5'
                : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] hover:bg-[var(--nim-bg-hover)]'
            }`}>
              <input
                type="radio"
                name="permissionMode"
                value="allow-all"
                checked={permissions.permissionMode === 'allow-all'}
                onChange={() => handlePermissionModeChange('allow-all')}
                className="sr-only"
              />
              <div className="permissions-mode-option-content flex items-start gap-3">
                <span className="material-symbols-outlined text-[var(--nim-text-muted)]">check_circle</span>
                <div className="permissions-mode-option-text flex flex-col gap-0.5">
                  <span className="permissions-mode-option-title text-sm font-medium text-[var(--nim-text)]">Allow edits only</span>
                  <span className="permissions-mode-option-description text-xs text-[var(--nim-text-muted)]">
                    {PROJECT_TRUST_CHOICE_DESCRIPTIONS['allow-edits-only']}
                  </span>
                </div>
              </div>
            </label>
            <label className={`permissions-mode-option flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
              permissions.permissionMode === 'bypass-all'
                ? 'border-[var(--nim-primary)] bg-[var(--nim-primary)]/5'
                : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] hover:bg-[var(--nim-bg-hover)]'
            }`}>
              <input
                type="radio"
                name="permissionMode"
                value="bypass-all"
                checked={permissions.permissionMode === 'bypass-all'}
                onChange={() => handlePermissionModeChange('bypass-all')}
                className="sr-only"
              />
              <div className="permissions-mode-option-content flex items-start gap-3">
                <span className="material-symbols-outlined text-[var(--nim-text-muted)]">check_circle</span>
                <div className="permissions-mode-option-text flex flex-col gap-0.5">
                  <span className="permissions-mode-option-title text-sm font-medium text-[var(--nim-text)]">
                    {PROJECT_TRUST_CHOICE_LABELS[
                      getProjectTrustChoice('bypass-all', permissions.allowAllUsesClassifier)
                    ]}
                  </span>
                  <span className="permissions-mode-option-description text-xs text-[var(--nim-text-muted)]">
                    {PROJECT_TRUST_CHOICE_DESCRIPTIONS[
                      getProjectTrustChoice('bypass-all', permissions.allowAllUsesClassifier)
                    ]}
                  </span>
                </div>
              </div>
            </label>

            {permissions.permissionMode === 'bypass-all' && (
              <label className="permissions-allow-all-classifier flex items-start gap-2 mt-1 ml-9 cursor-pointer">
                <input
                  type="checkbox"
                  checked={permissions.allowAllUsesClassifier}
                  onChange={(e) => handleAllowAllUsesClassifierChange(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-xs text-[var(--nim-text-muted)]">
                  Pause risky operations such as deploys and destructive commands for confirmation
                  with Agent-verified checks.
                </span>
              </label>
            )}
          </div>
        </div>
      )}

      {/* Workspace Root Group Banner */}
      {(permissions.enclosingRootGroups?.length ?? 0) > 0 && (
        <div
          className="permissions-root-group-banner mb-6 p-4 rounded-lg border border-[var(--nim-primary)]/40 bg-[var(--nim-primary)]/5"
          data-testid="permissions-root-group-banner"
        >
          <div className="flex items-center justify-between gap-2 mb-1">
            <div className="flex items-center gap-2">
              <span className="text-xs px-2 py-0.5 rounded-full bg-[var(--nim-primary)]/20 text-[var(--nim-primary)] font-medium">
                Workspace Root Group
              </span>
              <span className="text-sm font-semibold text-[var(--nim-text)] font-mono">
                {permissions.enclosingRootGroups!.map((g) => g.path).join(', ')}
              </span>
            </div>
          </div>
          <p className="text-xs text-[var(--nim-text-muted)] m-0 leading-relaxed">
            This project belongs to an enclosing Workspace Root Group. It inherits shared directory access, multi-repo git commit privileges, and cross-project session orchestration across repositories under that root.
          </p>
        </div>
      )}

      {/* Additional Directories & Commit Scope Section - Only show when trusted */}
      {permissions?.permissionMode !== null && (
        <div className="permissions-section mb-6">
          <div className="permissions-section-header flex items-center justify-between gap-2 text-sm font-medium text-[var(--nim-text)] mb-2">
            <div className="flex items-center gap-2">
              <span>Additional Directories</span>
              <span className="permissions-section-count text-xs px-1.5 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text-muted)]">
                {(permissions?.additionalDirectories.length || 0) +
                  (permissions?.enclosingRootGroups?.filter((g) => g.allowFilesystemAccess).length || 0) +
                  (permissions?.globalDefaultDirectories?.length || 0)}
              </span>
            </div>
          </div>
          <p className="permissions-section-description text-xs text-[var(--nim-text-muted)] mb-3">
            Allow the agent to access and commit changes in directories or multi-repo parent roots outside this project.
          </p>

          {/* Enclosing Root Group Directories */}
          {(permissions?.enclosingRootGroups?.length ?? 0) > 0 && (
            <div className="flex flex-col gap-2 mb-2">
              {permissions.enclosingRootGroups!.map((group) => (
                <div
                  key={`root-group-${group.path}`}
                  className="permissions-directory-item flex items-center justify-between p-2.5 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-primary)]/30"
                >
                  <div className="permissions-directory-path flex items-center gap-2 min-w-0 flex-1">
                    <span className="material-symbols-outlined text-[var(--nim-primary)] text-base">folder_special</span>
                    <div className="min-w-0 flex-1">
                      <div className="permissions-directory-path-text text-xs font-mono text-[var(--nim-text)] truncate" title={group.path}>
                        {group.path}
                      </div>
                      <div className="text-[11px] text-[var(--nim-text-muted)]">
                        Enclosing Root Group{typeof group.repoCount === 'number' ? ` · ${group.repoCount} nested git repos` : ''}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] px-2 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text-muted)]">
                      From Root Group
                    </span>
                    {group.allowGitCommits && (
                      <span className="text-[11px] px-2 py-0.5 rounded bg-[var(--nim-success)]/15 text-[var(--nim-success)]">
                        Git Commits Allowed
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Global Default Accessible Directories */}
          {(permissions?.globalDefaultDirectories?.length ?? 0) > 0 && (
            <div className="flex flex-col gap-2 mb-2">
              {permissions.globalDefaultDirectories!.map((globalDir) => (
                <div
                  key={`global-dir-${globalDir.path}`}
                  className="permissions-directory-item flex items-center justify-between p-2.5 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]"
                >
                  <div className="permissions-directory-path flex items-center gap-2 min-w-0 flex-1">
                    <span className="material-symbols-outlined text-[var(--nim-text-muted)] text-base">home</span>
                    <div className="min-w-0 flex-1">
                      <div className="permissions-directory-path-text text-xs font-mono text-[var(--nim-text)] truncate" title={globalDir.path}>
                        {globalDir.path}
                      </div>
                      <div className="text-[11px] text-[var(--nim-text-muted)]">
                        Global default directory (configured in Application → Agent Features)
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] px-2 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text-muted)]">
                      Global Default
                    </span>
                    {globalDir.allowGitCommits && (
                      <span className="text-[11px] px-2 py-0.5 rounded bg-[var(--nim-success)]/15 text-[var(--nim-success)]">
                        Git Commits Allowed
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {permissions?.additionalDirectories.length === 0 &&
          (permissions?.enclosingRootGroups?.length ?? 0) === 0 &&
          (permissions?.globalDefaultDirectories?.length ?? 0) === 0 ? (
            <div className="permissions-empty-state text-xs text-[var(--nim-text-faint)] py-4 px-3 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] mb-3">
              No additional directories. The agent can only access files within this project.
            </div>
          ) : permissions?.additionalDirectories.length > 0 ? (
            <div className="permissions-directory-list flex flex-col gap-2 mb-3">
              {permissions?.additionalDirectories.map((dir) => (
                <div key={dir.path} className="permissions-directory-item flex items-center justify-between p-2 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] gap-3">
                  <div className="permissions-directory-path flex items-center gap-2 min-w-0 flex-1">
                    <span className="material-symbols-outlined text-[var(--nim-text-muted)] text-base">folder</span>
                    <span className="permissions-directory-path-text text-xs text-[var(--nim-text)] font-mono truncate" title={dir.path}>{dir.path}</span>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <label className="flex items-center gap-1.5 text-xs text-[var(--nim-text-muted)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={dir.allowGitCommits !== false}
                        onChange={(e) => void handleToggleDirectoryCommitAllowed(dir.path, e.target.checked)}
                      />
                      <span>Allow Git Commits</span>
                    </label>
                    <button
                      className="permissions-directory-remove w-6 h-6 flex items-center justify-center rounded text-[var(--nim-text-muted)] hover:text-[var(--nim-error)] hover:bg-[var(--nim-bg-hover)] cursor-pointer bg-transparent border-none"
                      onClick={() => handleRemoveDirectory(dir.path)}
                      title="Remove directory"
                    >
                      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" className="w-3.5 h-3.5">
                        <path d="M2 4h12M6 4V2.5A1.5 1.5 0 017.5 1h1A1.5 1.5 0 0110 2.5V4M5 7v5M8 7v5M11 7v5M3 4v9.5A1.5 1.5 0 004.5 15h7a1.5 1.5 0 001.5-1.5V4"/>
                      </svg>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          <div className="flex items-center gap-2 flex-wrap">
            <button
              className="btn-secondary permissions-add-directory-btn px-3 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] cursor-pointer flex items-center gap-1 disabled:opacity-50"
              onClick={handleAddDirectory}
              disabled={isAddingDirectory}
            >
              <span className="material-symbols-outlined text-base">add</span>
              Add Directory
            </button>
            <button
              type="button"
              className="btn-secondary px-3 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] cursor-pointer flex items-center gap-1"
              onClick={() => void handleAddWorkspaceRootGroupFromProject()}
              data-testid="project-add-root-group-btn"
            >
              <span className="material-symbols-outlined text-base">create_new_folder</span>
              Add Parent as Root Group
            </button>
          </div>
        </div>
      )}

      {/* Cross-Project Session Access Section - Only show when trusted */}
      {permissions?.permissionMode !== null && (
        <div className="permissions-section mb-6" data-testid="cross-project-session-access-section">
          <div className="permissions-section-header flex items-center gap-2 text-sm font-medium text-[var(--nim-text)] mb-2">
            <span>Cross-Project Session Access</span>
          </div>
          <p className="permissions-section-description text-xs text-[var(--nim-text-muted)] mb-3">
            Control whether AI sessions in this project can list, read, create, and send prompts to sessions in other projects.
          </p>

          {(() => {
            const currentMode = permissions.crossProjectSessionAccess?.mode ?? 'inherit';
            const isSelectedOrInherit = currentMode === 'inherit' || currentMode === 'selected';
            const allowedWorkspaces = permissions.crossProjectSessionAccess?.allowedWorkspacePaths ?? [];
            const allowedRoots = permissions.crossProjectSessionAccess?.allowedRootPaths ?? [];
            const rootGroups = (permissions.enclosingRootGroups ?? []).filter(
              (g) => g.allowCrossProjectSessions !== false,
            );

            return (
              <div className="flex flex-col gap-2">
                <label
                  className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                    currentMode === 'isolated'
                      ? 'border-[var(--nim-primary)] bg-[var(--nim-primary)]/5'
                      : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] hover:bg-[var(--nim-bg-hover)]'
                  }`}
                >
                  <input
                    type="radio"
                    name="crossProjectSessionMode"
                    checked={currentMode === 'isolated'}
                    onChange={() => void handleCrossProjectModeChange('isolated')}
                    className="mt-0.5"
                  />
                  <div className="flex flex-col gap-0.5">
                    <span className="text-sm font-medium text-[var(--nim-text)]">
                      Isolated to this project only
                    </span>
                    <span className="text-xs text-[var(--nim-text-muted)]">
                      Sessions can only inspect and orchestrate sessions inside {workspaceName || 'this project'}.
                    </span>
                  </div>
                </label>

                <label
                  className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                    isSelectedOrInherit
                      ? 'border-[var(--nim-primary)] bg-[var(--nim-primary)]/5'
                      : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] hover:bg-[var(--nim-bg-hover)]'
                  }`}
                >
                  <input
                    type="radio"
                    name="crossProjectSessionMode"
                    checked={isSelectedOrInherit}
                    onChange={() => void handleCrossProjectModeChange('selected')}
                    className="mt-0.5"
                  />
                  <div className="flex flex-col gap-1 flex-1 min-w-0">
                    <span className="text-sm font-medium text-[var(--nim-text)]">
                      Root Group &amp; Selected Projects
                    </span>
                    <span className="text-xs text-[var(--nim-text-muted)]">
                      Allow session access across shared Workspace Root Groups plus any projects or parent roots selected below.
                    </span>
                    <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
                      {rootGroups.map((g) => (
                        <span
                          key={g.path}
                          className="text-[11px] font-mono px-2 py-0.5 rounded bg-[var(--nim-primary)]/15 text-[var(--nim-primary)]"
                        >
                          Root Group: {g.path}/*
                        </span>
                      ))}
                      {allowedRoots.map((r) => (
                        <span
                          key={r}
                          className="text-[11px] font-mono px-2 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)]"
                        >
                          {r}/*
                        </span>
                      ))}
                      {allowedWorkspaces.map((w) => (
                        <span
                          key={w}
                          className="text-[11px] font-mono px-2 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)]"
                        >
                          {w}
                        </span>
                      ))}
                      <button
                        type="button"
                        className="btn-secondary px-2.5 py-1 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] cursor-pointer"
                        onClick={(e) => {
                          e.preventDefault();
                          void handleOpenProjectPicker();
                        }}
                        data-testid="select-cross-projects-btn"
                      >
                        Select Projects…
                      </button>
                    </div>
                  </div>
                </label>

                <label
                  className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                    currentMode === 'all'
                      ? 'border-[var(--nim-primary)] bg-[var(--nim-primary)]/5'
                      : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] hover:bg-[var(--nim-bg-hover)]'
                  }`}
                >
                  <input
                    type="radio"
                    name="crossProjectSessionMode"
                    checked={currentMode === 'all'}
                    onChange={() => void handleCrossProjectModeChange('all')}
                    className="mt-0.5"
                  />
                  <div className="flex flex-col gap-0.5">
                    <span className="text-sm font-medium text-[var(--nim-text)]">
                      All local projects (Unrestricted)
                    </span>
                    <span className="text-xs text-[var(--nim-text-muted)]">
                      Sessions in this project can discover, create, read, and control sessions in any local Nimbalyst project.
                    </span>
                  </div>
                </label>
              </div>
            );
          })()}
        </div>
      )}

      {/* Cross-Project Selection Modal */}
      {isProjectPickerOpen && (
        <div
          className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/60 p-4"
          data-testid="cross-project-picker-modal"
        >
          <div className="w-full max-w-[540px] rounded-lg border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] shadow-xl overflow-hidden flex flex-col">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--nim-border)]">
              <div>
                <div className="text-sm font-semibold text-[var(--nim-text)]">
                  Select Projects for Cross-Project Session Access
                </div>
                <div className="text-xs text-[var(--nim-text-muted)]">
                  Choose which workspaces or root directories {workspaceName} sessions can access
                </div>
              </div>
              <button
                type="button"
                className="text-xs text-[var(--nim-text-muted)] hover:text-[var(--nim-text)] bg-transparent border-none cursor-pointer"
                onClick={() => setIsProjectPickerOpen(false)}
              >
                ✕
              </button>
            </div>

            <div className="p-4 flex flex-col gap-3 max-h-[420px] overflow-y-auto">
              <input
                type="text"
                className="w-full px-3 py-1.5 rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] text-xs text-[var(--nim-text)]"
                placeholder="Filter projects by name or path..."
                value={projectSearchFilter}
                onChange={(e) => setProjectSearchFilter(e.target.value)}
              />

              {draftAllowedRoots.size > 0 && (
                <div>
                  <div className="text-[11px] font-semibold uppercase text-[var(--nim-text-muted)] mb-1">
                    Allowed Root Directories (All child projects)
                  </div>
                  <div className="flex flex-col gap-1">
                    {Array.from(draftAllowedRoots).map((rootPath) => (
                      <label
                        key={rootPath}
                        className="flex items-center justify-between p-2 rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] text-xs cursor-pointer"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
                            checked={draftAllowedRoots.has(rootPath)}
                            onChange={(e) => {
                              setDraftAllowedRoots((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(rootPath);
                                else next.delete(rootPath);
                                return next;
                              });
                            }}
                          />
                          <span className="font-mono text-[var(--nim-text)] truncate">{rootPath}/*</span>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <div className="text-[11px] font-semibold uppercase text-[var(--nim-text-muted)] mb-1">
                  Known Local Projects
                </div>
                <div className="flex flex-col border border-[var(--nim-border)] rounded bg-[var(--nim-bg)] max-h-[220px] overflow-y-auto">
                  {knownProjects
                    .filter((proj) => {
                      const q = projectSearchFilter.trim().toLowerCase();
                      if (!q) return true;
                      return (
                        proj.name.toLowerCase().includes(q) || proj.path.toLowerCase().includes(q)
                      );
                    })
                    .map((proj) => (
                      <label
                        key={proj.path}
                        className="flex items-center justify-between gap-2 px-3 py-2 border-b last:border-b-0 border-[var(--nim-border)] text-xs cursor-pointer hover:bg-[var(--nim-bg-hover)]"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
                            checked={draftAllowedWorkspaces.has(proj.path)}
                            onChange={(e) => {
                              setDraftAllowedWorkspaces((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(proj.path);
                                else next.delete(proj.path);
                                return next;
                              });
                            }}
                          />
                          <span className="font-medium text-[var(--nim-text)]">{proj.name}</span>
                          <span className="font-mono text-[var(--nim-text-muted)] truncate">{proj.path}</span>
                        </div>
                      </label>
                    ))}
                  {knownProjects.length === 0 && (
                    <div className="p-3 text-xs text-[var(--nim-text-faint)]">
                      No other projects discovered yet. Use &quot;+ Add Folder Rule…&quot; below to allow a root directory or project path.
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between px-4 py-3 border-t border-[var(--nim-border)] bg-[var(--nim-bg-tertiary)]">
              <button
                type="button"
                className="btn-secondary px-2.5 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] cursor-pointer"
                onClick={() => void handleAddDraftRootRule()}
              >
                + Add Folder Rule…
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="btn-secondary px-3 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] cursor-pointer"
                  onClick={() => setIsProjectPickerOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-primary px-3 py-1.5 rounded text-xs font-medium bg-[var(--nim-primary)] text-white hover:bg-[var(--nim-primary-hover)] cursor-pointer border-none"
                  onClick={() => void handleSaveProjectPicker()}
                  data-testid="save-cross-project-rules-btn"
                >
                  Save Access Rules
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Allowed URL Patterns Section - Only show when trusted */}
      {permissions?.permissionMode !== null && (
        <div className="permissions-section mb-6">
          <div className="permissions-section-header flex items-center gap-2 text-sm font-medium text-[var(--nim-text)] mb-2">
            <span>Allowed URL Patterns</span>
            <span className="permissions-section-count text-xs px-1.5 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text-muted)]">{permissions?.allowedUrlPatterns?.length || 0}</span>
          </div>
          <p className="permissions-section-description text-xs text-[var(--nim-text-muted)] mb-3">
            Allow the agent to fetch or curl specific domains.
            Use wildcards like <code className="bg-[var(--nim-bg-tertiary)] px-1 py-0.5 rounded">*.github.com</code> to allow all subdomains.
          </p>

          {/* All Domains Allowed Card */}
          {isAllDomainsAllowed ? (
            <div className="permissions-all-domains-card flex items-center justify-between p-3 rounded-lg border border-[var(--nim-primary)]/30 bg-[var(--nim-primary)]/5">
              <div className="permissions-all-domains-info flex items-center gap-3">
                <span className="material-symbols-outlined permissions-all-domains-icon text-[var(--nim-primary)]">public</span>
                <div className="permissions-all-domains-text flex flex-col">
                  <span className="permissions-all-domains-title text-sm font-medium text-[var(--nim-text)]">All domains allowed</span>
                  <span className="permissions-all-domains-description text-xs text-[var(--nim-text-muted)]">
                    The agent can fetch from any URL without asking.
                  </span>
                </div>
              </div>
              <button
                className="btn-secondary px-3 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] cursor-pointer"
                onClick={handleRevokeAllDomains}
              >
                Revoke
              </button>
            </div>
          ) : (
            <>
              {(permissions?.allowedUrlPatterns?.length || 0) === 0 && !isAddingUrl ? (
                <div className="permissions-empty-state text-xs text-[var(--nim-text-faint)] py-4 px-3 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] mb-3">
                  No URL patterns allowed yet. The agent will ask before making web requests.
                </div>
              ) : (
                <div className="permissions-url-list flex flex-col gap-2 mb-3">
                  {permissions?.allowedUrlPatterns?.map((urlPattern) => (
                    <div key={urlPattern.pattern} className="permissions-url-item flex items-center justify-between p-2 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]">
                      <div className="permissions-url-info flex flex-col min-w-0 flex-1">
                        <span className="permissions-url-pattern text-xs font-medium text-[var(--nim-text)] font-mono">{urlPattern.pattern}</span>
                        {urlPattern.description && (
                          <span className="permissions-url-description text-xs text-[var(--nim-text-muted)]">{urlPattern.description}</span>
                        )}
                      </div>
                      <button
                        className="permissions-url-remove w-6 h-6 flex items-center justify-center rounded text-[var(--nim-text-muted)] hover:text-[var(--nim-error)] hover:bg-[var(--nim-bg-hover)] cursor-pointer bg-transparent border-none"
                        onClick={() => handleRemoveUrlPattern(urlPattern.pattern)}
                        title="Remove URL pattern"
                      >
                        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" className="w-3.5 h-3.5">
                          <path d="M2 4h12M6 4V2.5A1.5 1.5 0 017.5 1h1A1.5 1.5 0 0110 2.5V4M5 7v5M8 7v5M11 7v5M3 4v9.5A1.5 1.5 0 004.5 15h7a1.5 1.5 0 001.5-1.5V4"/>
                        </svg>
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {isAddingUrl ? (
                <div className="permissions-add-url-form flex flex-col gap-2 p-3 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]">
                  <input
                    type="text"
                    className="permissions-url-input px-3 py-1.5 rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)] text-sm placeholder:text-[var(--nim-text-faint)]"
                    placeholder="URL pattern (e.g., *.github.com)"
                    value={newUrlPattern}
                    onChange={(e) => setNewUrlPattern(e.target.value)}
                    autoFocus
                  />
                  <input
                    type="text"
                    className="permissions-url-input px-3 py-1.5 rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)] text-sm placeholder:text-[var(--nim-text-faint)]"
                    placeholder="Description (optional)"
                    value={newUrlDescription}
                    onChange={(e) => setNewUrlDescription(e.target.value)}
                  />
                  <div className="permissions-add-url-actions flex items-center gap-2 justify-end mt-1">
                    <button
                      className="btn-secondary px-3 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] cursor-pointer"
                      onClick={() => {
                        setIsAddingUrl(false);
                        setNewUrlPattern('');
                        setNewUrlDescription('');
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      className="btn-primary px-3 py-1.5 rounded text-xs font-medium bg-[var(--nim-primary)] text-white hover:bg-[var(--nim-primary-hover)] cursor-pointer disabled:opacity-50"
                      onClick={handleAddUrlPattern}
                      disabled={!newUrlPattern.trim()}
                    >
                      Add
                    </button>
                  </div>
                </div>
              ) : (
                <div className="permissions-url-actions flex items-center gap-2">
                  <button
                    className="btn-secondary permissions-add-url-btn px-3 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] cursor-pointer flex items-center gap-1"
                    onClick={() => setIsAddingUrl(true)}
                  >
                    <span className="material-symbols-outlined text-base">add</span>
                    Add URL Pattern
                  </button>
                  <button
                    className="btn-secondary permissions-allow-all-btn px-3 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] cursor-pointer flex items-center gap-1"
                    onClick={handleAllowAllDomains}
                  >
                    <span className="material-symbols-outlined text-base">public</span>
                    Allow All Domains
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Allowed Patterns Section - Only show when trusted */}
      {permissions?.permissionMode !== null && (
        <div className="permissions-section mb-6">
          <div className="permissions-section-header flex items-center gap-2 text-sm font-medium text-[var(--nim-text)] mb-2">
            <span>Allowed Patterns</span>
            <span className="permissions-section-count text-xs px-1.5 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text-muted)]">{permissions?.allowedPatterns.length || 0}</span>
          </div>
          {permissions?.allowedPatterns.length === 0 ? (
            <div className="permissions-empty-state text-xs text-[var(--nim-text-faint)] py-4 px-3 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]">
              No patterns allowed yet. When you approve a command, its pattern will appear here.
            </div>
          ) : (
            <div className="permissions-pattern-list flex flex-col gap-2">
              {permissions?.allowedPatterns.map((rule) => (
                <div key={rule.pattern} className="permissions-pattern-item flex items-center justify-between p-2 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]">
                  <span className="permissions-pattern-name text-xs font-medium text-[var(--nim-text)] font-mono">{rule.displayName}</span>
                  <button
                    className="permissions-pattern-remove w-6 h-6 flex items-center justify-center rounded text-[var(--nim-text-muted)] hover:text-[var(--nim-error)] hover:bg-[var(--nim-bg-hover)] cursor-pointer bg-transparent border-none"
                    onClick={() => handleRemovePattern(rule.pattern, 'allowed')}
                    title="Remove pattern"
                  >
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" className="w-3.5 h-3.5">
                      <path d="M2 4h12M6 4V2.5A1.5 1.5 0 017.5 1h1A1.5 1.5 0 0110 2.5V4M5 7v5M8 7v5M11 7v5M3 4v9.5A1.5 1.5 0 004.5 15h7a1.5 1.5 0 001.5-1.5V4"/>
                    </svg>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}


      {/* Footer */}
      {permissions?.permissionMode !== null && (
        permissions?.allowedPatterns.length ||
        permissions?.allowedUrlPatterns?.length ||
        permissions?.additionalDirectories?.length
      ) ? (
        <div className="permissions-footer pt-4 border-t border-[var(--nim-border)]">
          <button
            className="btn-secondary px-3 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] cursor-pointer"
            onClick={handleResetToDefaults}
          >
            Reset to Defaults
          </button>
        </div>
      ) : null}
    </div>
  );
};
