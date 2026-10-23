import React, { useCallback, useEffect, useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { usePostHog } from 'posthog-js/react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import {
  advancedSettingsAtom,
  setAdvancedSettingsAtom,
  aiDebugSettingsAtom,
  setAIDebugSettingsAtom,
  type WorkspaceRootGroupInfo,
  type GlobalAccessibleDirectoryInfo,
  type DefaultCrossProjectSessionMode,
} from '../../store/atoms/appSettings';
import { autoCommitEnabledAtom, setAutoCommitEnabledAtom } from '../../store/atoms/autoCommitAtoms';
import { settingAtom } from '../../store/atoms/settingAtomFamily';
import { ALPHA_FEATURES, type AlphaFeatureTag } from '../../../shared/alphaFeatures';
import { AlphaBadge, SETTINGS_ALPHA_TOOLTIP } from '../common/AlphaBadge';
import { SettingsToggle } from '../GlobalSettings/SettingsToggle';

const AGENT_FEATURE_TAGS: AlphaFeatureTag[] = [
  'super-loops',
  'blitz',
  'meta-agent',
];

interface WorkflowSourceSettings {
  workspaceClaudeCompatibilityEnabled: boolean;
  includeProjectClaudeSources: boolean;
  includeUserClaudeSources: boolean;
  extensionWorkflowsEnabled: boolean;
}

interface WorkflowExportSettings {
  codexEnabled: boolean;
  claudeGeneratedExtensionWorkflowsEnabled: boolean;
}

type AttachmentStagingMode = 'temp' | 'workspace' | 'custom';

export function AgentFeaturesPanel() {
  const posthog = usePostHog();
  const [externalSessionFollowEnabled, setExternalSessionFollowEnabled] = useAtom(settingAtom('app.externalSessionFollowEnabled'));
  const [settings] = useAtom(advancedSettingsAtom);
  const [, updateSettings] = useAtom(setAdvancedSettingsAtom);
  const { alphaFeatures } = settings;

  const autoCommitEnabled = useAtomValue(autoCommitEnabledAtom);
  const setAutoCommitEnabled = useSetAtom(setAutoCommitEnabledAtom);
  const usageLimitAutoResumeEnabled = useAtomValue(settingAtom('ai.usageLimitAutoResumeEnabled'));

  const [showMcpSessionStatus, setShowMcpSessionStatus] = useAtom(
    settingAtom('ai.showMcpSessionStatus'),
  ) as [boolean, (value: boolean) => void];

  const [promptSuggestionsEnabled, setPromptSuggestionsEnabled] = useAtom(
    settingAtom('ai.promptSuggestionsEnabled'),
  ) as [boolean, (value: boolean) => void];

  const [aiDebugSettings] = useAtom(aiDebugSettingsAtom);
  const [, updateAIDebugSettings] = useAtom(setAIDebugSettingsAtom);
  const { showToolCalls, chatShowToolCalls, aiDebugLogging, showPromptAdditions } = aiDebugSettings;
  const [workflowSettingsLoading, setWorkflowSettingsLoading] = useState(false);
  const [preferredAgentLanguage, setPreferredAgentLanguage] = useState<string>('');
  const [apiUpstreamUrl, setApiUpstreamUrl] = useState<string>('');
  const [apiUpstreamError, setApiUpstreamError] = useState<string | null>(null);
  const [attachmentStagingMode, setAttachmentStagingMode] = useState<AttachmentStagingMode>('temp');
  const [persistedAttachmentStagingMode, setPersistedAttachmentStagingMode] = useState<AttachmentStagingMode>('temp');
  const [attachmentCustomPath, setAttachmentCustomPath] = useState('');
  const [attachmentStagingError, setAttachmentStagingError] = useState<string | null>(null);
  const [currentWorkspacePath, setCurrentWorkspacePath] = useState<string | null>(null);
  const [offerAttachmentGitignore, setOfferAttachmentGitignore] = useState(false);
  const [addAttachmentGitignore, setAddAttachmentGitignore] = useState(true);
  const [workflowSourceSettings, setWorkflowSourceSettings] = useState<WorkflowSourceSettings>({
    workspaceClaudeCompatibilityEnabled: false,
    includeProjectClaudeSources: false,
    includeUserClaudeSources: false,
    extensionWorkflowsEnabled: false,
  });
  const [workflowExportSettings, setWorkflowExportSettings] = useState<WorkflowExportSettings>({
    codexEnabled: false,
    claudeGeneratedExtensionWorkflowsEnabled: false,
  });
  const [workspaceRootGroups, setWorkspaceRootGroups] = useState<WorkspaceRootGroupInfo[]>([]);
  const [globalDefaultDirectories, setGlobalDefaultDirectories] = useState<GlobalAccessibleDirectoryInfo[]>([]);
  const [defaultCrossProjectSessionMode, setDefaultCrossProjectSessionMode] =
    useState<DefaultCrossProjectSessionMode>('root-groups-and-allowlist');
  const [homeDir, setHomeDir] = useState<string>('');

  const isDevelopment = import.meta.env.DEV;

  const handleAlphaToggle = (tag: AlphaFeatureTag, enabled: boolean) => {
    updateSettings({
      alphaFeatures: { ...alphaFeatures, [tag]: enabled },
    });
    posthog?.capture('alpha_feature_toggled', {
      feature_tag: tag,
      enabled,
      source: 'agent_features_panel',
    });
  };

  const features = AGENT_FEATURE_TAGS
    .map((tag) => ALPHA_FEATURES.find((f) => f.tag === tag))
    .filter((f): f is (typeof ALPHA_FEATURES)[number] => f != null);

  useEffect(() => {
    const loadAgentWorkflowSettings = async () => {
      try {
        const settings = await window.electronAPI.claudeCode.getSettings();
        const workflowSettings = await window.electronAPI.agentWorkflows.getSettings();
        setApiUpstreamUrl(settings.apiUpstreamUrl ?? '');
        setWorkflowSourceSettings({
          workspaceClaudeCompatibilityEnabled: workflowSettings.sourceSettings.workspaceClaudeCompatibilityEnabled,
          includeProjectClaudeSources: workflowSettings.sourceSettings.includeProjectClaudeSources ?? settings.projectCommandsEnabled,
          includeUserClaudeSources: workflowSettings.sourceSettings.includeUserClaudeSources ?? settings.userCommandsEnabled,
          extensionWorkflowsEnabled: workflowSettings.sourceSettings.extensionWorkflowsEnabled,
        });
        setWorkflowExportSettings(workflowSettings.exportSettings);
      } catch (err) {
        console.error('Failed to load agent workflow settings:', err);
      }
    };

    loadAgentWorkflowSettings();
  }, []);

  useEffect(() => {
    const loadAttachmentSettings = async () => {
      try {
        const [config, workspace] = await Promise.all([
          window.electronAPI.invoke('attachment-staging:get-settings'),
          window.electronAPI.invoke('workspace:get-current'),
        ]) as [
          { mode: AttachmentStagingMode; customPath?: string },
          { path?: string } | null,
        ];
        setAttachmentStagingMode(config.mode);
        setPersistedAttachmentStagingMode(config.mode);
        setAttachmentCustomPath(config.customPath ?? '');
        const workspacePath = workspace?.path ?? null;
        setCurrentWorkspacePath(workspacePath);
        if (workspacePath) {
          const status = await window.electronAPI.invoke(
            'attachment:workspace-staging-status',
            workspacePath,
          ) as { shouldOffer: boolean };
          setOfferAttachmentGitignore(status.shouldOffer);
        }
      } catch (err) {
        console.error('Failed to load attachment staging settings:', err);
      }
    };
    void loadAttachmentSettings();
  }, []);

  const loadIsolationSettings = useCallback(async () => {
    try {
      const res = (await window.electronAPI?.invoke?.('permissions:getIsolationSettings')) as {
        workspaceRootGroups?: WorkspaceRootGroupInfo[];
        globalDefaultDirectories?: GlobalAccessibleDirectoryInfo[];
        defaultCrossProjectSessionMode?: DefaultCrossProjectSessionMode;
        homeDir?: string;
      } | null;
      if (res) {
        setWorkspaceRootGroups(res.workspaceRootGroups ?? []);
        setGlobalDefaultDirectories(res.globalDefaultDirectories ?? []);
        if (res.defaultCrossProjectSessionMode) {
          setDefaultCrossProjectSessionMode(res.defaultCrossProjectSessionMode);
        }
        if (res.homeDir) {
          setHomeDir(res.homeDir);
        }
      }
    } catch (err) {
      console.error('Failed to load isolation settings:', err);
    }
  }, []);

  useEffect(() => {
    void loadIsolationSettings();
  }, [loadIsolationSettings]);

  const handleAddRootGroup = useCallback(async () => {
    try {
      const result = await window.electronAPI.invoke('dialog:openDirectory', {
        title: 'Select Workspace Root Group Directory (e.g. ~/src/ChessCom)',
        buttonLabel: 'Add Root Group',
      });
      if (result?.filePaths?.[0]) {
        const dirPath = result.filePaths[0];
        const next: WorkspaceRootGroupInfo[] = [
          ...workspaceRootGroups.filter((g) => g.path !== dirPath),
          {
            path: dirPath,
            allowFilesystemAccess: true,
            allowGitCommits: true,
            allowCrossProjectSessions: true,
            inheritTrust: true,
          },
        ];
        const saved = await window.electronAPI.invoke('permissions:setWorkspaceRootGroups', next);
        if (saved?.workspaceRootGroups) {
          setWorkspaceRootGroups(saved.workspaceRootGroups);
        } else {
          setWorkspaceRootGroups(next);
        }
      }
    } catch (err) {
      console.error('Failed to add workspace root group:', err);
    }
  }, [workspaceRootGroups]);

  const handleUpdateRootGroup = useCallback(
    async (pathKey: string, patch: Partial<WorkspaceRootGroupInfo>) => {
      const next = workspaceRootGroups.map((g) => (g.path === pathKey ? { ...g, ...patch } : g));
      setWorkspaceRootGroups(next);
      try {
        const saved = await window.electronAPI.invoke('permissions:setWorkspaceRootGroups', next);
        if (saved?.workspaceRootGroups) {
          setWorkspaceRootGroups(saved.workspaceRootGroups);
        }
      } catch (err) {
        console.error('Failed to update workspace root group:', err);
      }
    },
    [workspaceRootGroups],
  );

  const handleRemoveRootGroup = useCallback(
    async (pathKey: string) => {
      const next = workspaceRootGroups.filter((g) => g.path !== pathKey);
      setWorkspaceRootGroups(next);
      try {
        const saved = await window.electronAPI.invoke('permissions:setWorkspaceRootGroups', next);
        if (saved?.workspaceRootGroups) {
          setWorkspaceRootGroups(saved.workspaceRootGroups);
        }
      } catch (err) {
        console.error('Failed to remove workspace root group:', err);
      }
    },
    [workspaceRootGroups],
  );

  const handleAddGlobalDefaultDir = useCallback(async (explicitPath?: string) => {
    try {
      let dirPath = explicitPath;
      if (!dirPath) {
        const result = await window.electronAPI.invoke('dialog:openDirectory', {
          title: 'Select Global Default Accessible Directory',
          buttonLabel: 'Add Directory',
        });
        dirPath = result?.filePaths?.[0];
      }
      if (dirPath) {
        const next: GlobalAccessibleDirectoryInfo[] = [
          ...globalDefaultDirectories.filter((d) => d.path !== dirPath),
          { path: dirPath, allowGitCommits: true },
        ];
        const saved = await window.electronAPI.invoke('permissions:setGlobalDefaultDirectories', next);
        setGlobalDefaultDirectories(saved?.globalDefaultDirectories ?? next);
      }
    } catch (err) {
      console.error('Failed to add global default directory:', err);
    }
  }, [globalDefaultDirectories]);

  const handleToggleGlobalDirCommits = useCallback(
    async (pathKey: string, allowGitCommits: boolean) => {
      const next = globalDefaultDirectories.map((d) =>
        d.path === pathKey ? { ...d, allowGitCommits } : d,
      );
      setGlobalDefaultDirectories(next);
      try {
        const saved = await window.electronAPI.invoke('permissions:setGlobalDefaultDirectories', next);
        if (saved?.globalDefaultDirectories) {
          setGlobalDefaultDirectories(saved.globalDefaultDirectories);
        }
      } catch (err) {
        console.error('Failed to update global default directory:', err);
      }
    },
    [globalDefaultDirectories],
  );

  const handleRemoveGlobalDefaultDir = useCallback(
    async (pathKey: string) => {
      const next = globalDefaultDirectories.filter((d) => d.path !== pathKey);
      setGlobalDefaultDirectories(next);
      try {
        const saved = await window.electronAPI.invoke('permissions:setGlobalDefaultDirectories', next);
        if (saved?.globalDefaultDirectories) {
          setGlobalDefaultDirectories(saved.globalDefaultDirectories);
        }
      } catch (err) {
        console.error('Failed to remove global default directory:', err);
      }
    },
    [globalDefaultDirectories],
  );

  const handleDefaultCrossProjectModeChange = useCallback(
    async (mode: DefaultCrossProjectSessionMode) => {
      setDefaultCrossProjectSessionMode(mode);
      try {
        await window.electronAPI.invoke('permissions:setDefaultCrossProjectSessionMode', mode);
      } catch (err) {
        console.error('Failed to save default cross-project session mode:', err);
      }
    },
    [],
  );

  const saveAttachmentStaging = useCallback(async (
    mode: AttachmentStagingMode,
    customPath = attachmentCustomPath,
  ) => {
    setAttachmentStagingError(null);
    try {
      const saved = await window.electronAPI.invoke('attachment-staging:set-settings', {
        mode,
        ...(mode === 'custom' ? { customPath } : {}),
      }) as { mode: AttachmentStagingMode; customPath?: string };
      setAttachmentStagingMode(saved.mode);
      setPersistedAttachmentStagingMode(saved.mode);
      setAttachmentCustomPath(saved.customPath ?? customPath);
      if (mode === 'workspace' && addAttachmentGitignore && offerAttachmentGitignore && currentWorkspacePath) {
        await window.electronAPI.invoke('attachment:append-workspace-gitignore', currentWorkspacePath);
        setOfferAttachmentGitignore(false);
      }
    } catch (err) {
      setAttachmentStagingError(err instanceof Error ? err.message : String(err));
    }
  }, [addAttachmentGitignore, attachmentCustomPath, currentWorkspacePath, offerAttachmentGitignore]);

  useEffect(() => {
    const loadPreferredAgentLanguage = async () => {
      try {
        const language = await window.electronAPI.invoke('preferred-agent-language:get');
        setPreferredAgentLanguage(typeof language === 'string' ? language : '');
      } catch (err) {
        console.error('Failed to load preferred agent language:', err);
      }
    };
    loadPreferredAgentLanguage();
  }, []);

  const handlePreferredAgentLanguageChange = useCallback(async (value: string) => {
    setPreferredAgentLanguage(value);
    try {
      await window.electronAPI.invoke('preferred-agent-language:set', value);
    } catch (err) {
      console.error('Failed to save preferred agent language:', err);
    }
  }, []);

  // Persist on blur (not per-keystroke) so a half-typed URL doesn't flash a
  // validation error. The main process re-validates (loopback-only) and returns
  // the error to surface inline; a value it rejects is NOT saved.
  const handleApiUpstreamBlur = useCallback(async () => {
    try {
      const result = await window.electronAPI.claudeCode.setApiUpstreamUrl(apiUpstreamUrl);
      if (result.success) {
        setApiUpstreamError(null);
      } else {
        setApiUpstreamError(result.error);
      }
    } catch (err) {
      setApiUpstreamError(err instanceof Error ? err.message : 'Failed to save upstream URL');
    }
  }, [apiUpstreamUrl]);

  const handleWorkflowSourceToggle = useCallback(async (
    key: keyof WorkflowSourceSettings,
    enabled: boolean,
  ) => {
    setWorkflowSettingsLoading(true);
    try {
      const next = await window.electronAPI.agentWorkflows.setSourceSettings({ [key]: enabled });
      setWorkflowSourceSettings(next);
    } catch (err) {
      console.error('Failed to update workflow source settings:', err);
    } finally {
      setWorkflowSettingsLoading(false);
    }
  }, []);

  const handleWorkflowExportToggle = useCallback(async (
    key: keyof WorkflowExportSettings,
    enabled: boolean,
  ) => {
    setWorkflowSettingsLoading(true);
    try {
      const next = await window.electronAPI.agentWorkflows.setExportSettings({ [key]: enabled });
      setWorkflowExportSettings(next);
    } catch (err) {
      console.error('Failed to update workflow export settings:', err);
    } finally {
      setWorkflowSettingsLoading(false);
    }
  }, []);

  return (
    <div className="provider-panel flex flex-col">
      <div className="provider-panel-header mb-6 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-2 text-[var(--nim-text)]">
          Agent Features
        </h3>
        <p className="provider-panel-description text-sm leading-relaxed text-[var(--nim-text-muted)]">
          Settings that control how agent sessions behave.
        </p>
      </div>

      <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)]">
        <SettingsToggle
          checked={autoCommitEnabled}
          onChange={(checked) => {
            setAutoCommitEnabled(checked);
            posthog?.capture('auto_commit_toggled', { enabled: checked });
          }}
          name="Auto-approve Commits"
          description="Automatically approve when Claude proposes git commits."
        />

        <SettingsToggle
          checked={usageLimitAutoResumeEnabled}
          onChange={(checked) => {
            // Through main, not the atom: turning it off also cancels pending resumes.
            window.electronAPI.invoke('wakeup:set-usage-limit-auto-resume', checked).catch((error: unknown) => {
              console.error('[AgentFeaturesPanel] Failed to set usage-limit auto-resume:', error);
            });
          }}
          name="Resume after usage limits reset"
          description="When a Claude usage limit stops a session, continue it automatically once the limit resets."
          testId="usage-limit-auto-resume-toggle"
        />

        <SettingsToggle
          checked={externalSessionFollowEnabled}
          onChange={setExternalSessionFollowEnabled}
          name="Follow external agent sessions"
          description="Automatically follow Claude Code and Codex CLI sessions in open workspaces and their worktrees only. Off by default."
          testId="external-session-follow-setting"
        />

        <SettingsToggle
          checked={showMcpSessionStatus}
          onChange={(checked) => setShowMcpSessionStatus(checked)}
          name="Show MCP Server Status"
          description="Show a chip in the session header listing this session's MCP servers, which are connected, and which never reached it."
          testId="show-mcp-session-status-toggle"
        />

        <SettingsToggle
          checked={promptSuggestionsEnabled}
          onChange={(checked) => setPromptSuggestionsEnabled(checked)}
          name="Suggest next prompt"
          description="After a Claude Code turn you started, show a predicted next prompt in the input. Press Tab to fill it in, then Enter to send. Each suggestion is one extra model call that reuses the conversation cache."
          testId="prompt-suggestions-toggle"
        />

        <div className="agent-preferred-language flex items-start justify-between gap-4 py-3">
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-[var(--nim-text)] leading-tight">
              Preferred Agent Language
            </div>
            <div className="text-xs text-[var(--nim-text-muted)] leading-snug mt-0.5">
              Preferred language for AI-generated session names (e.g. "Japanese", "ja", "Spanish"). Leave blank to let the agent pick based on the conversation.
            </div>
          </div>
          <input
            type="text"
            value={preferredAgentLanguage}
            onChange={(e) => handlePreferredAgentLanguageChange(e.target.value)}
            placeholder="e.g. ja"
            className="w-40 py-1.5 px-3 rounded-md text-sm bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
            data-testid="preferred-agent-language-input"
          />
        </div>

        <div
          className="attachment-staging-settings mt-3 rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-3"
          data-testid="attachment-staging-settings"
        >
          <div className="text-sm font-semibold text-[var(--nim-text)]">Attachment staging directory</div>
          <p className="mb-3 mt-1 text-xs leading-relaxed text-[var(--nim-text-muted)]">
            Choose where files are placed before an agent reads them. OS temporary storage keeps current behavior; workspace storage avoids broad AppData deny rules.
          </p>
          <div className="flex flex-col gap-2">
            {([
              ['temp', 'OS temporary directory'],
              ['workspace', 'nimbalyst-local/attachments/ in each workspace'],
              ['custom', 'Custom absolute directory'],
            ] as Array<[AttachmentStagingMode, string]>).map(([mode, label]) => (
              <label key={mode} className="flex cursor-pointer items-center gap-2 text-sm text-[var(--nim-text)]">
                <input
                  type="radio"
                  name="attachment-staging-mode"
                  checked={attachmentStagingMode === mode}
                  onChange={() => {
                    setAttachmentStagingMode(mode);
                    if (mode === 'temp') {
                      void saveAttachmentStaging(mode);
                    } else if (mode === 'custom' && attachmentCustomPath.trim()) {
                      void saveAttachmentStaging(mode);
                    } else if (mode === 'workspace' && !offerAttachmentGitignore) {
                      void saveAttachmentStaging(mode);
                    }
                  }}
                />
                {label}
              </label>
            ))}
          </div>
          {attachmentStagingMode === 'custom' && (
            <input
              type="text"
              value={attachmentCustomPath}
              onChange={(event) => setAttachmentCustomPath(event.target.value)}
              onBlur={() => { if (attachmentCustomPath.trim()) void saveAttachmentStaging('custom', attachmentCustomPath); }}
              placeholder="C:\\Nimbalyst\\attachments or /path/to/attachments"
              spellCheck={false}
              className="mt-3 w-full rounded-md border border-[var(--nim-border)] bg-[var(--nim-bg)] px-3 py-1.5 text-sm text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
            />
          )}
          {attachmentStagingMode === 'workspace' && offerAttachmentGitignore && currentWorkspacePath && (
            <label className="mt-3 flex cursor-pointer items-center gap-2 text-sm text-[var(--nim-text-muted)]">
              <input
                type="checkbox"
                checked={addAttachmentGitignore}
                onChange={(event) => setAddAttachmentGitignore(event.target.checked)}
              />
              Add nimbalyst-local/attachments/ to this workspace&apos;s .gitignore
            </label>
          )}
          {attachmentStagingMode === 'workspace' &&
            (persistedAttachmentStagingMode !== 'workspace' || offerAttachmentGitignore) && (
              <button
                type="button"
                className="nim-btn-primary mt-3"
                onClick={() => void saveAttachmentStaging('workspace')}
              >
                Apply workspace staging
              </button>
            )}
          {attachmentStagingError && (
            <p className="select-text mb-0 mt-2 text-xs text-[var(--nim-error)]">{attachmentStagingError}</p>
          )}
        </div>
      </div>

      {/* Workspace Isolation & Shared Roots Section */}
      <div
        className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)]"
        data-testid="workspace-isolation-settings"
      >
        <div className="mb-4">
          <div className="flex items-center justify-between gap-2 mb-1">
            <h4 className="provider-panel-section-title text-base font-semibold text-[var(--nim-text)] m-0">
              Workspace Root Groups (Multi-Repo Ecosystems)
            </h4>
            <button
              type="button"
              className="btn-secondary px-3 py-1.5 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] cursor-pointer flex items-center gap-1"
              onClick={handleAddRootGroup}
              data-testid="add-workspace-root-group-btn"
            >
              <MaterialSymbol icon="add" size={14} />
              Add Root Group
            </button>
          </div>
          <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-3">
            Define parent directories (such as a multi-repo root folder) where all child projects share a unified boundary. Any project opened inside a Root Group can edit and commit across repositories under that root and orchestrate sibling project sessions.
          </p>

          {workspaceRootGroups.length === 0 ? (
            <div className="text-xs text-[var(--nim-text-faint)] py-3 px-3 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]">
              No Workspace Root Groups configured. Projects are isolated to their own directory unless configured here or in Project Settings.
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {workspaceRootGroups.map((group) => (
                <div
                  key={group.path}
                  className="workspace-root-group-card rounded-lg border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-3"
                  data-testid="workspace-root-group-item"
                >
                  <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-[var(--nim-border)]">
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold font-mono text-[var(--nim-text)] truncate" title={group.path}>
                        {group.path}
                      </div>
                      {typeof group.repoCount === 'number' && (
                        <div className="text-[11px] text-[var(--nim-text-muted)]">
                          {group.repoCount} {group.repoCount === 1 ? 'git repository' : 'git repositories'} discovered directly under root · Applies to all nested repos
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="px-2 py-1 rounded text-xs text-[var(--nim-text-muted)] hover:text-[var(--nim-error)] hover:bg-[var(--nim-bg-hover)] cursor-pointer bg-transparent border-none"
                      onClick={() => void handleRemoveRootGroup(group.path)}
                      title="Remove Root Group"
                    >
                      Remove
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-[var(--nim-text)]">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={group.allowFilesystemAccess}
                        onChange={(e) =>
                          void handleUpdateRootGroup(group.path, { allowFilesystemAccess: e.target.checked })
                        }
                      />
                      <span>Shared filesystem access under root</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={group.allowGitCommits}
                        onChange={(e) =>
                          void handleUpdateRootGroup(group.path, { allowGitCommits: e.target.checked })
                        }
                      />
                      <span>Allow git commits in any repo under root</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={group.allowCrossProjectSessions}
                        onChange={(e) =>
                          void handleUpdateRootGroup(group.path, { allowCrossProjectSessions: e.target.checked })
                        }
                      />
                      <span>Shared cross-project session control</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={group.inheritTrust === true}
                        onChange={(e) =>
                          void handleUpdateRootGroup(group.path, { inheritTrust: e.target.checked })
                        }
                      />
                      <span>Auto-trust projects under root</span>
                    </label>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Global Default Accessible Directories */}
        <div className="mb-4 pt-3 border-t border-[var(--nim-border)]">
          <div className="flex items-center justify-between gap-2 mb-1">
            <h4 className="provider-panel-section-title text-sm font-semibold text-[var(--nim-text)] m-0">
              Global Default Accessible Directories
            </h4>
            <div className="flex items-center gap-2">
              {homeDir && !globalDefaultDirectories.some((d) => d.path === homeDir) && (
                <button
                  type="button"
                  className="btn-secondary px-2.5 py-1 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] cursor-pointer"
                  onClick={() => void handleAddGlobalDefaultDir(homeDir)}
                  data-testid="add-home-default-dir-btn"
                >
                  + Add Home (~)
                </button>
              )}
              <button
                type="button"
                className="btn-secondary px-2.5 py-1 rounded text-xs font-medium border border-[var(--nim-border)] bg-transparent text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] cursor-pointer"
                onClick={() => void handleAddGlobalDefaultDir()}
                data-testid="add-global-default-dir-btn"
              >
                + Add Default Directory
              </button>
            </div>
          </div>
          <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-2.5">
            Directories that all projects can access by default without adding them to each project individually. Sensitive credential paths (such as <code>~/.ssh</code> and <code>~/.aws</code>) remain protected.
          </p>

          {globalDefaultDirectories.length === 0 ? (
            <div className="text-xs text-[var(--nim-text-faint)] py-3 px-3 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]">
              No global default directories configured.
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {globalDefaultDirectories.map((dir) => (
                <div
                  key={dir.path}
                  className="global-default-dir-item flex items-center justify-between gap-3 p-2.5 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]"
                  data-testid="global-default-dir-item"
                >
                  <span className="text-xs font-mono text-[var(--nim-text)] truncate flex-1" title={dir.path}>
                    {dir.path}
                  </span>
                  <div className="flex items-center gap-3 shrink-0">
                    <label className="flex items-center gap-1.5 text-xs text-[var(--nim-text-muted)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={dir.allowGitCommits}
                        onChange={(e) => void handleToggleGlobalDirCommits(dir.path, e.target.checked)}
                      />
                      <span>Allow Git Commits</span>
                    </label>
                    <button
                      type="button"
                      className="px-2 py-0.5 rounded text-xs text-[var(--nim-text-muted)] hover:text-[var(--nim-error)] hover:bg-[var(--nim-bg-hover)] cursor-pointer bg-transparent border-none"
                      onClick={() => void handleRemoveGlobalDefaultDir(dir.path)}
                      title="Remove default directory"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Default Cross-Project Session Policy */}
        <div className="pt-3 border-t border-[var(--nim-border)] flex items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-[var(--nim-text)]">
              Default Cross-Project Session Policy
            </div>
            <div className="text-xs text-[var(--nim-text-muted)] leading-snug mt-0.5">
              Default session isolation behavior for projects that use the inherited session policy.
            </div>
          </div>
          <select
            value={defaultCrossProjectSessionMode}
            onChange={(e) =>
              void handleDefaultCrossProjectModeChange(e.target.value as DefaultCrossProjectSessionMode)
            }
            className="py-1.5 px-2.5 rounded-md text-xs bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
            data-testid="default-cross-project-session-mode-select"
          >
            <option value="isolated">Isolated per project only</option>
            <option value="root-groups-and-allowlist">Allow within Root Groups &amp; allowlists</option>
            <option value="all-projects">Allow all projects by default</option>
          </select>
        </div>
      </div>

      <div className="provider-panel-section">
        <div className="flex items-center gap-2 mb-2">
          <h4 className="provider-panel-section-title text-base font-semibold text-[var(--nim-text)] m-0">Experimental</h4>
          <AlphaBadge size="sm" tooltip={SETTINGS_ALPHA_TOOLTIP} />
        </div>

        <div className="flex items-start gap-2 p-3 mb-3 rounded border border-[var(--nim-warning)]/30 bg-[var(--nim-warning)]/10">
          <MaterialSymbol icon="science" size={16} className="text-[var(--nim-warning)] shrink-0 mt-0.5" />
          <p className="m-0 text-[13px] text-[var(--nim-text)] leading-snug">
            These features may change, regress, or be removed. Some require a restart to take full effect.
          </p>
        </div>

        <div className="claude-api-upstream mb-4 rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-3">
          <h5 className="text-sm font-semibold mb-1.5 text-[var(--nim-text)]">
            Custom Claude API upstream
          </h5>
          <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-2">
            Route the Claude Code CLI's API traffic through a local proxy (e.g. a token-compression
            layer, gateway, or cache) before it reaches Anthropic. Leave blank to connect directly.
            A base path is honored — e.g. <code>http://127.0.0.1:8787/anthropic</code>.
          </p>
          <div className="flex items-start gap-2 p-2 mb-2 rounded border border-[var(--nim-warning)]/30 bg-[var(--nim-warning)]/10">
            <MaterialSymbol icon="lock" size={14} className="text-[var(--nim-warning)] shrink-0 mt-0.5" />
            <p className="m-0 text-[12px] text-[var(--nim-text)] leading-snug">
              This host receives your subscription token and full prompt content, so only loopback
              addresses (<code>127.0.0.1</code>, <code>localhost</code>) are allowed. Restart sessions to apply.
            </p>
          </div>
          <input
            type="text"
            value={apiUpstreamUrl}
            onChange={(e) => {
              setApiUpstreamUrl(e.target.value);
              if (apiUpstreamError) setApiUpstreamError(null);
            }}
            onBlur={handleApiUpstreamBlur}
            placeholder="http://127.0.0.1:8787/anthropic"
            spellCheck={false}
            className="w-full py-1.5 px-3 rounded-md text-sm bg-[var(--nim-bg)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
            data-testid="claude-api-upstream-input"
          />
          {apiUpstreamError && (
            <p className="claude-api-upstream-error mt-1.5 text-xs text-[var(--nim-error)] leading-snug">
              {apiUpstreamError}
            </p>
          )}
        </div>

        <div className="mb-4 rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-3">
          <h5 className="text-sm font-semibold mb-1.5 text-[var(--nim-text)]">
            Agent skills and commands compatibility
          </h5>
          <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-2">
            Control which command and skill sources feed the shared picker and which generated compatibility exports are written for Claude Code and Codex.
          </p>

          <div className="border-b border-[var(--nim-border)] mb-2">
            <SettingsToggle
              checked={workflowSourceSettings.workspaceClaudeCompatibilityEnabled}
              onChange={(checked) => handleWorkflowSourceToggle('workspaceClaudeCompatibilityEnabled', checked)}
              disabled={workflowSettingsLoading}
              name="Workspace Claude compatibility"
              description="Import project and user .claude commands and skills into the shared workflow registry."
            />
            <SettingsToggle
              checked={workflowSourceSettings.includeProjectClaudeSources}
              onChange={(checked) => handleWorkflowSourceToggle('includeProjectClaudeSources', checked)}
              disabled={workflowSettingsLoading || !workflowSourceSettings.workspaceClaudeCompatibilityEnabled}
              name="Project .claude sources"
              description="Include .claude/commands and .claude/skills from the current workspace."
            />
            <SettingsToggle
              checked={workflowSourceSettings.includeUserClaudeSources}
              onChange={(checked) => handleWorkflowSourceToggle('includeUserClaudeSources', checked)}
              disabled={workflowSettingsLoading || !workflowSourceSettings.workspaceClaudeCompatibilityEnabled}
              name="User .claude sources"
              description="Include ~/.claude commands and skills when you want user-level compatibility in the picker and exports."
            />
            <SettingsToggle
              checked={workflowSourceSettings.extensionWorkflowsEnabled}
              onChange={(checked) => handleWorkflowSourceToggle('extensionWorkflowsEnabled', checked)}
              disabled={workflowSettingsLoading}
              name="Extension workflows"
              description="Load provider-neutral agentWorkflows contributions and legacy Claude plugin workflows from enabled extensions."
            />
          </div>

          <div>
            <SettingsToggle
              checked={workflowExportSettings.codexEnabled}
              onChange={(checked) => handleWorkflowExportToggle('codexEnabled', checked)}
              disabled={workflowSettingsLoading}
              name="Codex generated skills"
              description="Export registry workflows into .agents/skills/.nimbalyst-generated before Codex turns."
            />
            <SettingsToggle
              checked={workflowExportSettings.claudeGeneratedExtensionWorkflowsEnabled}
              onChange={(checked) => handleWorkflowExportToggle('claudeGeneratedExtensionWorkflowsEnabled', checked)}
              disabled={workflowSettingsLoading}
              name="Claude generated extension workflows"
              description="Generate Claude plugin shims for extension agentWorkflows under .claude/plugins/.nimbalyst-generated."
            />
          </div>
        </div>

        {features.map((feature) => (
          <SettingsToggle
            key={feature.tag}
            checked={alphaFeatures[feature.tag] ?? false}
            onChange={(checked) => handleAlphaToggle(feature.tag, checked)}
            name={feature.name}
            description={feature.description}
          />
        ))}

        <SettingsToggle
          checked={chatShowToolCalls}
          onChange={(checked) => updateAIDebugSettings({ chatShowToolCalls: checked })}
          name="Show Tool Calls in Chat"
          description="Display tool call rows in the AI chat view. Turn off to hide tool activity and see only the conversational messages."
        />
      </div>

      {isDevelopment && (
        <div className="provider-panel-section py-4 mt-4 border-t border-[var(--nim-border)]">
          <h4 className="provider-panel-section-title text-base font-semibold mb-2 text-[var(--nim-text)]">Developer Options</h4>
          <p className="text-sm leading-relaxed text-[var(--nim-text-muted)] mb-2">
            Only available in development mode.
          </p>

          <SettingsToggle
            checked={showToolCalls}
            onChange={(checked) => updateAIDebugSettings({ showToolCalls: checked })}
            name="Show All Tool Calls"
            description="Display all MCP tool calls in the AI chat sidebar, including Edit/applyDiff calls."
          />

          <SettingsToggle
            checked={aiDebugLogging}
            onChange={(checked) => updateAIDebugSettings({ aiDebugLogging: checked })}
            name="AI Debug Logging"
            description="Capture detailed logs of all AI editing operations including LLM requests/responses."
          />

          <SettingsToggle
            checked={showPromptAdditions}
            onChange={(checked) => updateAIDebugSettings({ showPromptAdditions: checked })}
            name="Show Prompt Additions"
            description="Display system prompt additions and context that Nimbalyst appends to Claude Code requests."
          />
        </div>
      )}
    </div>
  );
}
