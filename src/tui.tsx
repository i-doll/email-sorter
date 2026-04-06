import React, { useEffect, useRef, useState } from "react";
import { Box, render, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";
import {
  createDefaultConfig,
  createProfileId,
  defaultCategories,
  resolveActiveProfile,
  resolveCategories,
  resolveProvider,
  saveConfig,
} from "./config.js";
import { classifyMessage, shouldAutoApply } from "./classifier.js";
import { HistoryStore } from "./history.js";
import { ImapMailbox } from "./imap.js";
import {
  createOAuthFlow,
  exchangeAuthorizationCode,
  openSystemBrowser,
  OPENAI_CODEX_BASE_URL,
  waitForAuthorizationCode,
} from "./oauth.js";
import { createProviderClient } from "./providers.js";
import { SecretStore } from "./secrets.js";
import type {
  AppConfig,
  AppMode,
  AppPaths,
  ClassificationResult,
  EmailContent,
  EmailFolder,
  EmailPreview,
  HistoryEntry,
  ProfileConfig,
  ProviderConfig,
  ProviderType,
} from "./types.js";
import { clip, nowIso } from "./utils.js";

type FocusArea = "folders" | "messages";
type SetupPhase = "form" | "oauth-pending" | "oauth-manual" | "saving";
type SettingsPhase = "form" | "oauth-pending" | "oauth-manual" | "saving";

interface TuiProps {
  paths: AppPaths;
  initialConfig: AppConfig | null;
  secrets: SecretStore;
  history: HistoryStore;
}

interface SetupAnswers {
  profileName: string;
  imapHost: string;
  secure: string;
  imapPort: string;
  username: string;
  password: string;
  providerType: string;
  model: string;
  apiKey: string;
  callbackPort: string;
  oauthManualCode: string;
}

interface ProviderSettingsAnswers {
  providerType: string;
  model: string;
  apiKey: string;
  callbackPort: string;
  oauthManualCode: string;
}

interface SetupStep {
  key: keyof SetupAnswers;
  label: string;
  placeholder?: string | undefined;
  initialValue?: string | undefined;
  mask?: string | undefined;
}

interface ModelOption {
  value: string;
  label: string;
}

interface ProviderSettingsStep {
  key: keyof ProviderSettingsAnswers;
  label: string;
  placeholder?: string | undefined;
  mask?: string | undefined;
}

const initialSetupAnswers: SetupAnswers = {
  profileName: "Primary mailbox",
  imapHost: "imap.gmail.com",
  secure: "y",
  imapPort: "993",
  username: "",
  password: "",
  providerType: "openai-platform",
  model: "gpt-5.4-mini",
  apiKey: "",
  callbackPort: "1455",
  oauthManualCode: "",
};

const initialProviderSettingsAnswers: ProviderSettingsAnswers = {
  providerType: "openai-platform",
  model: "gpt-5.4-mini",
  apiKey: "",
  callbackPort: "1455",
  oauthManualCode: "",
};

const PROVIDER_TYPE_OPTIONS: ModelOption[] = [
  { value: "openai-platform", label: "OpenAI Platform API" },
  { value: "anthropic", label: "Anthropic API" },
  { value: "openai-codex-oauth", label: "OpenAI Codex OAuth" },
];

const PROVIDER_MODEL_OPTIONS: Record<ProviderType, ModelOption[]> = {
  "openai-platform": [
    { value: "gpt-5.4", label: "GPT-5.4" },
    { value: "gpt-5.4-mini", label: "GPT-5.4 mini" },
    { value: "gpt-5.4-nano", label: "GPT-5.4 nano" },
    { value: "gpt-5-mini", label: "GPT-5 mini" },
  ],
  "openai-codex-oauth": [
    { value: "gpt-5.4", label: "GPT-5.4 (current)" },
    { value: "gpt-5.4-mini", label: "GPT-5.4 mini" },
    { value: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
    { value: "gpt-5.2-codex", label: "GPT-5.2 Codex" },
    { value: "gpt-5.2", label: "GPT-5.2" },
    { value: "gpt-5.1-codex-max", label: "GPT-5.1 Codex max" },
    { value: "gpt-5.1-codex-mini", label: "GPT-5.1 Codex mini" },
  ],
  anthropic: [
    { value: "claude-opus-4-6", label: "Claude Opus 4.6" },
    { value: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    { value: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
  ],
};

export async function runTui(
  paths: AppPaths,
  initialConfig: AppConfig | null,
  secrets: SecretStore,
  history: HistoryStore,
): Promise<void> {
  const instance = render(
    <EmailSorterApp
      paths={paths}
      initialConfig={initialConfig}
      secrets={secrets}
      history={history}
    />,
    {
      exitOnCtrlC: true,
      patchConsole: true,
    },
  );

  await instance.waitUntilExit();
}

function EmailSorterApp({
  paths,
  initialConfig,
  secrets,
  history,
}: TuiProps): React.JSX.Element {
  const { exit } = useApp();
  const [config, setConfig] = useState<AppConfig | null>(initialConfig);
  const [fatalError, setFatalError] = useState<string | null>(null);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      exit();
    }
  });

  if (fatalError) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text color="red">Fatal error: {fatalError}</Text>
        <Text dimColor>Press Ctrl+C to exit.</Text>
      </Box>
    );
  }

  return config ? (
    <Dashboard
      config={config}
      paths={paths}
      history={history}
      secrets={secrets}
      onConfigChange={setConfig}
      onFatalError={setFatalError}
    />
  ) : (
    <SetupWizard
      paths={paths}
      secrets={secrets}
      onComplete={setConfig}
      onFatalError={setFatalError}
    />
  );
}

function SetupWizard({
  paths,
  secrets,
  onComplete,
  onFatalError,
}: {
  paths: AppPaths;
  secrets: SecretStore;
  onComplete: (config: AppConfig) => void;
  onFatalError: (message: string) => void;
}): React.JSX.Element {
  const [answers, setAnswers] = useState<SetupAnswers>(initialSetupAnswers);
  const [phase, setPhase] = useState<SetupPhase>("form");
  const [stepIndex, setStepIndex] = useState(0);
  const [status, setStatus] = useState<string>(
    "First-run setup. Press Enter to submit each field.",
  );
  const [manualFlow, setManualFlow] = useState<ReturnType<
    typeof createOAuthFlow
  > | null>(null);

  const providerType = normalizeProviderType(answers.providerType);
  const steps = getSetupSteps(providerType);
  const oauthManualStep: SetupStep = {
    key: "oauthManualCode",
    label: "Paste the redirect URL or authorization code",
    placeholder: "http://127.0.0.1:1455/auth/callback?code=...",
  };
  const currentStep =
    phase === "oauth-manual"
      ? oauthManualStep
      : steps[Math.min(stepIndex, steps.length - 1)];
  const currentStepKey = currentStep?.key;
  const currentChoices = getStepChoices(providerType, currentStep?.key);
  const [selectedChoiceIndex, setSelectedChoiceIndex] = useState(0);

  useEffect(() => {
    if (phase !== "oauth-pending") {
      return;
    }

    let cancelled = false;
    const callbackPort = parsePort(answers.callbackPort, 1455);
    const flow = createOAuthFlow(callbackPort);
    setManualFlow(flow);

    const run = async (): Promise<void> => {
      try {
        setStatus(
          "Opening browser for OpenAI Codex OAuth. Waiting for localhost callback...",
        );
        await openSystemBrowser(flow.authorizeUrl);
        const authCode = await waitForAuthorizationCode(flow.state, callbackPort);
        if (cancelled) {
          return;
        }

        if (!authCode) {
          setPhase("oauth-manual");
          setStatus(
            "Automatic callback did not complete. Paste the redirect URL or raw authorization code.",
          );
          return;
        }

        await finalizeSetup({
          answers,
          authCode,
          flow,
          paths,
          secrets,
          setStatus,
          onComplete,
        });
      } catch (error) {
        if (!cancelled) {
          onFatalError((error as Error).message);
        }
      }
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [answers, onComplete, onFatalError, paths, phase, secrets]);

  useEffect(() => {
    if (currentChoices.length === 0 || !currentStepKey) {
      setSelectedChoiceIndex(0);
      return;
    }

    const currentValue = answers[currentStepKey];
    const matchedIndex = currentChoices.findIndex(
      (choice) => choice.value === currentValue,
    );
    setSelectedChoiceIndex(matchedIndex >= 0 ? matchedIndex : 0);
  }, [currentChoices, currentStepKey, answers.providerType, answers.model]);

  useInput((input, key) => {
    if (currentChoices.length > 0 && phase !== "oauth-pending") {
      if (key.upArrow || input === "k") {
        setSelectedChoiceIndex((current) => Math.max(0, current - 1));
        return;
      }

      if (key.downArrow || input === "j") {
        setSelectedChoiceIndex((current) =>
          Math.min(currentChoices.length - 1, current + 1),
        );
        return;
      }

      if (key.return) {
        const choice = currentChoices[selectedChoiceIndex];
        if (!choice || !currentStep) {
          return;
        }

        void handleSetupSubmit({
          value: choice.value,
          currentStep,
          answers,
          phase,
          stepIndex,
          steps,
          manualFlow,
          paths,
          secrets,
          onComplete,
          setAnswers,
          setPhase,
          setStatus,
          setStepIndex,
          onFatalError,
        }).catch((error: unknown) => {
          onFatalError((error as Error).message);
        });
        return;
      }
    }

    if ((key.escape || input === "q") && phase !== "saving") {
      onFatalError("Setup cancelled");
    }
  });

  if (!currentStep) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text color="red">Setup state is invalid.</Text>
      </Box>
    );
  }

  const currentValue = answers[currentStep.key] ?? "";

  return (
    <Box flexDirection="column" padding={1}>
      <Text bold color="cyan">
        Email Sorter Setup
      </Text>
      <Text dimColor>{status}</Text>
      <Box marginTop={1} flexDirection="column" borderStyle="round" paddingX={1}>
        <Text>
          Step {Math.min(stepIndex + 1, steps.length)} of {steps.length}
        </Text>
        {phase === "oauth-pending" ? (
          <>
            <Text color="yellow">Waiting for OAuth callback...</Text>
            {manualFlow ? <Text dimColor>{manualFlow.authorizeUrl}</Text> : null}
            <Text dimColor>Press q to cancel.</Text>
          </>
        ) : (
          <>
            <Text>{currentStep.label}</Text>
            {currentChoices.map((choice, index) => (
              <Text
                key={choice.value}
                {...(index === selectedChoiceIndex ? { color: "cyan" as const } : {})}
              >
                {index === selectedChoiceIndex ? "›" : " "} {index + 1}. {choice.label}
                {choice.value !== choice.label ? ` [${choice.value}]` : ""}
              </Text>
            ))}
            {currentChoices.length > 0 ? (
              <Text dimColor>Use up/down or j/k, then Enter.</Text>
            ) : (
              <TextInput
                value={currentValue}
                {...(currentStep.placeholder
                  ? { placeholder: currentStep.placeholder }
                  : {})}
                {...(currentStep.mask ? { mask: currentStep.mask } : {})}
                onChange={(value) => {
                  setAnswers((previous) => ({
                    ...previous,
                    [currentStep.key]: value,
                  }));
                }}
                onSubmit={async (value) => {
                  try {
                    await handleSetupSubmit({
                      value,
                      currentStep,
                      answers,
                      phase,
                      stepIndex,
                      steps,
                      manualFlow,
                      paths,
                      secrets,
                      onComplete,
                      setAnswers,
                      setPhase,
                      setStatus,
                      setStepIndex,
                      onFatalError,
                    });
                  } catch (error) {
                    onFatalError((error as Error).message);
                  }
                }}
              />
            )}
          </>
        )}
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>
          Provider options: openai-platform, anthropic, openai-codex-oauth
        </Text>
        <Text dimColor>
          Password and API key fields are stored locally after setup completes.
        </Text>
      </Box>
    </Box>
  );
}

function Dashboard({
  config,
  paths,
  history,
  secrets,
  onConfigChange,
  onFatalError,
}: {
  config: AppConfig;
  paths: AppPaths;
  history: HistoryStore;
  secrets: SecretStore;
  onConfigChange: (config: AppConfig) => void;
  onFatalError: (message: string) => void;
}): React.JSX.Element {
  const { exit } = useApp();
  const profile = resolveActiveProfile(config);
  const [mode, setMode] = useState<AppMode>(profile.defaultMode);
  const [focus, setFocus] = useState<FocusArea>("folders");
  const [status, setStatus] = useState<string>("Connecting to IMAP...");
  const [folders, setFolders] = useState<EmailFolder[]>([]);
  const [folderIndex, setFolderIndex] = useState(0);
  const [messages, setMessages] = useState<EmailPreview[]>([]);
  const [messageIndex, setMessageIndex] = useState(0);
  const [selectedMessage, setSelectedMessage] = useState<EmailContent | null>(null);
  const [classification, setClassification] = useState<ClassificationResult | null>(
    null,
  );
  const [historyEntries, setHistoryEntries] = useState<HistoryEntry[]>([]);
  const [confirmApply, setConfirmApply] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const mailboxRef = useRef<ImapMailbox | null>(null);

  useEffect(() => {
    let cancelled = false;

    const connect = async (): Promise<void> => {
      try {
        const password = await secrets.requireString(profile.imap.passwordSecretId);
        const mailbox = new ImapMailbox(profile.imap, password);
        mailboxRef.current = mailbox;
        await mailbox.connect();
        if (cancelled) {
          await mailbox.disconnect();
          return;
        }

        setStatus("Connected. Loading folders...");
        await refreshHistory(history, setHistoryEntries);
        await refreshFolders({
          mailbox,
          profile,
          selectedFolderPath: undefined,
          setFolders,
          setFolderIndex,
          setMessages,
          setMessageIndex,
          setSelectedMessage,
          setClassification,
          setStatus,
        });
      } catch (error) {
        if (!cancelled) {
          onFatalError((error as Error).message);
        }
      }
    };

    void connect();

    return () => {
      cancelled = true;
      const mailbox = mailboxRef.current;
      mailboxRef.current = null;
      if (mailbox) {
        void mailbox.disconnect();
      }
    };
  }, [history, onFatalError, profile, secrets]);

  const selectedFolder = folders[folderIndex];
  const selectedPreview = messages[messageIndex];

  useEffect(() => {
    const mailbox = mailboxRef.current;
    if (!mailbox || !selectedFolder) {
      return;
    }

    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        setStatus(`Loading messages for ${selectedFolder.path}...`);
        const nextMessages = await mailbox.listMessages(selectedFolder.path);
        if (cancelled) {
          return;
        }

        setMessages(nextMessages);
        const nextMessageIndex = nextMessages.length === 0 ? 0 : 0;
        setMessageIndex(nextMessageIndex);
        setClassification(null);

        if (nextMessages[0]) {
          const fullMessage = await mailbox.getMessage(
            nextMessages[0].folder,
            nextMessages[0].uid,
          );
          if (!cancelled) {
            setSelectedMessage(fullMessage);
            setStatus("Ready");
          }
        } else {
          setSelectedMessage(null);
          setStatus("Folder is empty");
        }
      } catch (error) {
        if (!cancelled) {
          setStatus((error as Error).message);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [selectedFolder]);

  useEffect(() => {
    const mailbox = mailboxRef.current;
    if (!mailbox || !selectedPreview || !selectedFolder) {
      return;
    }

    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const fullMessage = await mailbox.getMessage(
          selectedPreview.folder,
          selectedPreview.uid,
        );
        if (!cancelled) {
          setSelectedMessage(fullMessage);
          setClassification(null);
        }
      } catch (error) {
        if (!cancelled) {
          setStatus((error as Error).message);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [selectedFolder, selectedPreview?.uid]);

  useInput((input, key) => {
    if (settingsOpen) {
      return;
    }

    if (confirmApply) {
      if (input === "y") {
        setConfirmApply(false);
        void applySuggestedAction({
          classification,
          history,
          mailbox: mailboxRef.current,
          message: selectedMessage,
          mode,
          refresh: async () => {
            if (mailboxRef.current) {
              await refreshHistory(history, setHistoryEntries);
              await refreshFolders({
                mailbox: mailboxRef.current,
                profile,
                selectedFolderPath: selectedFolder?.path,
                setFolders,
                setFolderIndex,
                setMessages,
                setMessageIndex,
                setSelectedMessage,
                setClassification,
                setStatus,
              });
            }
          },
          setStatus,
        });
      }

      if (input === "n" || key.escape) {
        setConfirmApply(false);
        setStatus("Action cancelled");
      }
      return;
    }

    if (key.ctrl && input === "c") {
      exit();
      return;
    }

    if (isPaneSwitchKey(input, key)) {
      setFocus((current) => (current === "folders" ? "messages" : "folders"));
      return;
    }

    switch (input) {
      case "q":
        exit();
        return;
      case "j":
        moveSelection("down");
        return;
      case "k":
        moveSelection("up");
        return;
      case "r":
        if (mailboxRef.current) {
          void refreshFolders({
            mailbox: mailboxRef.current,
            profile,
            selectedFolderPath: selectedFolder?.path,
            setFolders,
            setFolderIndex,
            setMessages,
            setMessageIndex,
            setSelectedMessage,
            setClassification,
            setStatus,
          });
          void refreshHistory(history, setHistoryEntries);
        }
        return;
      case "c":
        void classifyCurrent();
        return;
      case "a":
        if (!classification || classification.suggestedAction.type === "none") {
          setStatus("No mailbox action is available for the current message");
          return;
        }
        if (mode === "suggest-and-confirm") {
          setConfirmApply(true);
          setStatus("Apply suggested action? Press y to confirm or n to cancel.");
        } else {
          void applySuggestedAction({
            classification,
            history,
            mailbox: mailboxRef.current,
            message: selectedMessage,
            mode,
            refresh: async () => {
              if (mailboxRef.current) {
                await refreshHistory(history, setHistoryEntries);
                await refreshFolders({
                  mailbox: mailboxRef.current,
                  profile,
                  selectedFolderPath: selectedFolder?.path,
                  setFolders,
                  setFolderIndex,
                  setMessages,
                  setMessageIndex,
                  setSelectedMessage,
                  setClassification,
                  setStatus,
                });
              }
            },
            setStatus,
          });
        }
        return;
      case "m":
        setMode((current) => cycleMode(current));
        return;
      case "s":
        setSettingsOpen(true);
        setStatus("Editing provider settings...");
        return;
      default:
        break;
    }

    if (key.upArrow) {
      moveSelection("up");
    } else if (key.downArrow) {
      moveSelection("down");
    }
  });

  const moveSelection = (direction: "up" | "down"): void => {
    if (focus === "folders") {
      setFolderIndex((current) => {
        if (folders.length === 0) {
          return current;
        }
        const next =
          direction === "up"
            ? Math.max(0, current - 1)
            : Math.min(folders.length - 1, current + 1);
        return next;
      });
      return;
    }

    setMessageIndex((current) => {
      if (messages.length === 0) {
        return current;
      }
      const next =
        direction === "up"
          ? Math.max(0, current - 1)
          : Math.min(messages.length - 1, current + 1);
      return next;
    });
  };

  const classifyCurrent = async (): Promise<void> => {
    try {
      if (!selectedMessage) {
        setStatus("No message selected");
        return;
      }

      setStatus("Classifying message...");
      const categories = resolveCategories(profile);
      const providerConfig = resolveProvider(profile);
      const provider = createProviderClient(providerConfig, secrets);
      const result = await classifyMessage(
        provider,
        selectedMessage,
        categories,
        {
          providerId: providerConfig.id,
          providerLabel: providerConfig.label,
          model: providerConfig.model,
        },
        mode,
        profile.privacyMode,
        profile.imap.archiveFolder,
      );
      setClassification(result);
      await history.append({
        timestamp: nowIso(),
        folder: selectedMessage.folder,
        uid: selectedMessage.uid,
        subject: selectedMessage.subject,
        providerId: providerConfig.id,
        mode,
        categoryId: result.category.id,
        confidence: result.confidence,
        suggestedAction: result.suggestedAction,
      });
      await refreshHistory(history, setHistoryEntries);
      setStatus(
        `Classified as ${result.category.name} (${result.confidence.toFixed(2)})`,
      );

      if (shouldAutoApply(mode, result)) {
        await applySuggestedAction({
          classification: result,
          history,
          mailbox: mailboxRef.current,
          message: selectedMessage,
          mode,
          refresh: async () => {
            if (mailboxRef.current) {
              await refreshHistory(history, setHistoryEntries);
              await refreshFolders({
                mailbox: mailboxRef.current,
                profile,
                selectedFolderPath: selectedFolder?.path,
                setFolders,
                setFolderIndex,
                setMessages,
                setMessageIndex,
                setSelectedMessage,
                setClassification,
                setStatus,
              });
            }
          },
          setStatus,
        });
      }
    } catch (error) {
      setStatus((error as Error).message);
    }
  };

  const provider = resolveProvider(profile);
  const footerText = confirmApply
    ? "Confirm apply: y yes | n cancel"
    : "tab switch pane | arrows/jk move | c classify | a apply | m cycle mode | s settings | r refresh | q quit";

  return (
    <Box flexDirection="column" padding={1}>
      <Text bold color="cyan">
        {profile.name}
      </Text>
      <Text>
        IMAP {profile.imap.username} | Provider {provider.label} ({provider.model})
        {" | "}Mode {mode} | Focus {focus}
      </Text>
      <Box marginTop={1} gap={1}>
        <Pane title={`Folders ${focus === "folders" ? "•" : ""}`} width="24%">
          {renderFolderLines(folders, folderIndex)}
        </Pane>
        <Pane title={`Messages ${focus === "messages" ? "•" : ""}`} width="36%">
          {renderMessageLines(messages, messageIndex)}
        </Pane>
        <Pane title="Detail" width="40%">
          {renderDetailLines(selectedMessage, classification)}
        </Pane>
      </Box>
      <Box marginTop={1}>
        <Pane title="Recent Activity" width="100%">
          {renderHistoryLines(historyEntries)}
        </Pane>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text color={status.startsWith("No ") ? "yellow" : "green"}>{status}</Text>
        <Text dimColor>{footerText}</Text>
      </Box>
      {settingsOpen ? (
        <ProviderSettingsEditor
          paths={paths}
          config={config}
          profile={profile}
          secrets={secrets}
          onCancel={() => {
            setSettingsOpen(false);
            setStatus("Settings closed");
          }}
          onSaved={(nextConfig) => {
            setSettingsOpen(false);
            onConfigChange(nextConfig);
            setStatus("Provider settings saved");
          }}
          onFatalError={onFatalError}
        />
      ) : null}
    </Box>
  );
}

function ProviderSettingsEditor({
  paths,
  config,
  profile,
  secrets,
  onCancel,
  onSaved,
  onFatalError,
}: {
  paths: AppPaths;
  config: AppConfig;
  profile: ProfileConfig;
  secrets: SecretStore;
  onCancel: () => void;
  onSaved: (config: AppConfig) => void;
  onFatalError: (message: string) => void;
}): React.JSX.Element {
  const activeProvider = resolveProvider(profile);
  const [answers, setAnswers] = useState<ProviderSettingsAnswers>(() => ({
    ...initialProviderSettingsAnswers,
    providerType: activeProvider.type,
    model: activeProvider.model,
    callbackPort:
      activeProvider.type === "openai-codex-oauth"
        ? String(activeProvider.callbackPort)
        : "1455",
  }));
  const [phase, setPhase] = useState<SettingsPhase>("form");
  const [stepIndex, setStepIndex] = useState(0);
  const [status, setStatus] = useState(
    "Edit provider and model. Leave API key blank to keep the current saved secret.",
  );
  const [manualFlow, setManualFlow] = useState<ReturnType<
    typeof createOAuthFlow
  > | null>(null);

  const providerType = normalizeProviderType(answers.providerType);
  const steps = getProviderSettingsSteps(providerType);
  const oauthManualStep: ProviderSettingsStep = {
    key: "oauthManualCode",
    label: "Paste the redirect URL or authorization code",
    placeholder: "http://127.0.0.1:1455/auth/callback?code=...",
  };
  const currentStep =
    phase === "oauth-manual"
      ? oauthManualStep
      : steps[Math.min(stepIndex, steps.length - 1)];
  const currentStepKey = currentStep?.key;
  const currentChoices = getStepChoices(providerType, currentStep?.key);
  const [selectedChoiceIndex, setSelectedChoiceIndex] = useState(0);

  useEffect(() => {
    if (phase !== "oauth-pending") {
      return;
    }

    let cancelled = false;
    const callbackPort = parsePort(answers.callbackPort, 1455);
    const flow = createOAuthFlow(callbackPort);
    setManualFlow(flow);

    const run = async (): Promise<void> => {
      try {
        setStatus("Opening browser for OpenAI Codex OAuth...");
        await openSystemBrowser(flow.authorizeUrl);
        const authCode = await waitForAuthorizationCode(flow.state, callbackPort);
        if (cancelled) {
          return;
        }

        if (!authCode) {
          setPhase("oauth-manual");
          setStatus(
            "Automatic callback did not complete. Paste the redirect URL or raw authorization code.",
          );
          return;
        }

        const nextConfig = await updateProviderSettings({
          config,
          profile,
          answers,
          authCode,
          flow,
          paths,
          secrets,
        });
        onSaved(nextConfig);
      } catch (error) {
        if (!cancelled) {
          onFatalError((error as Error).message);
        }
      }
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [answers, config, onFatalError, onSaved, paths, phase, profile, secrets]);

  useEffect(() => {
    if (currentChoices.length === 0 || !currentStepKey) {
      setSelectedChoiceIndex(0);
      return;
    }

    const currentValue = answers[currentStepKey];
    const matchedIndex = currentChoices.findIndex(
      (choice) => choice.value === currentValue,
    );
    setSelectedChoiceIndex(matchedIndex >= 0 ? matchedIndex : 0);
  }, [currentChoices, currentStepKey, answers.providerType, answers.model]);

  useInput((input, key) => {
    if (currentChoices.length > 0 && phase !== "oauth-pending") {
      if (key.upArrow || input === "k") {
        setSelectedChoiceIndex((current) => Math.max(0, current - 1));
        return;
      }

      if (key.downArrow || input === "j") {
        setSelectedChoiceIndex((current) =>
          Math.min(currentChoices.length - 1, current + 1),
        );
        return;
      }

      if (key.return) {
        const choice = currentChoices[selectedChoiceIndex];
        if (!choice || !currentStep) {
          return;
        }

        void (async () => {
          try {
            const nextAnswers = {
              ...answers,
              [currentStep.key]: choice.value,
            };
            setAnswers(nextAnswers);

            if (stepIndex < steps.length - 1) {
              if (currentStep.key === "providerType") {
                const normalized = normalizeProviderType(choice.value);
                setAnswers((previous) => ({
                  ...previous,
                  providerType: normalized,
                  model: defaultModelForProvider(normalized),
                  apiKey: "",
                }));
              }

              if (currentStep.key === "model") {
                setAnswers((previous) => ({
                  ...previous,
                  model: resolveModelSelection(
                    normalizeProviderType(nextAnswers.providerType),
                    choice.value,
                  ),
                }));
              }

              setStepIndex(stepIndex + 1);
              setStatus("Editing provider settings...");
              return;
            }

            if (normalizeProviderType(nextAnswers.providerType) === "openai-codex-oauth") {
              setPhase("oauth-pending");
              setStatus("Starting OpenAI Codex OAuth...");
              return;
            }

            const nextConfig = await updateProviderSettings({
              config,
              profile,
              answers: nextAnswers,
              authCode: null,
              flow: null,
              paths,
              secrets,
            });
            onSaved(nextConfig);
          } catch (error) {
            onFatalError((error as Error).message);
          }
        })();
        return;
      }
    }

    if (key.escape) {
      onCancel();
      return;
    }

    if (phase !== "oauth-pending" && input === "q") {
      onCancel();
    }
  });

  if (!currentStep) {
    return (
      <Box marginTop={1} borderStyle="round" flexDirection="column" paddingX={1}>
        <Text color="red">Settings state is invalid.</Text>
      </Box>
    );
  }

  const currentValue = answers[currentStep.key] ?? "";

  return (
    <Box marginTop={1} borderStyle="round" flexDirection="column" paddingX={1}>
      <Text bold color="yellow">
        Provider Settings
      </Text>
      <Text dimColor>{status}</Text>
      <Text>
        Step {Math.min(stepIndex + 1, steps.length)} of {steps.length}
      </Text>
      {phase === "oauth-pending" ? (
        <>
          <Text color="yellow">Waiting for OAuth callback...</Text>
          {manualFlow ? <Text dimColor>{manualFlow.authorizeUrl}</Text> : null}
          <Text dimColor>Press Esc to cancel.</Text>
        </>
      ) : (
        <>
          <Text>{currentStep.label}</Text>
          {currentChoices.map((choice, index) => (
            <Text
              key={choice.value}
              {...(index === selectedChoiceIndex ? { color: "cyan" as const } : {})}
            >
              {index === selectedChoiceIndex ? "›" : " "} {index + 1}. {choice.label}
              {choice.value !== choice.label ? ` [${choice.value}]` : ""}
            </Text>
          ))}
          {currentChoices.length > 0 ? (
            <Text dimColor>Use up/down or j/k, then Enter.</Text>
          ) : (
            <TextInput
              value={currentValue}
              {...(currentStep.placeholder
                ? { placeholder: currentStep.placeholder }
                : {})}
              {...(currentStep.mask ? { mask: currentStep.mask } : {})}
              onChange={(value) => {
                setAnswers((previous) => ({
                  ...previous,
                  [currentStep.key]: value,
                }));
              }}
              onSubmit={async (value) => {
                try {
                  const nextAnswers = {
                    ...answers,
                    [currentStep.key]: value,
                  };
                  setAnswers(nextAnswers);

                  if (phase === "oauth-manual") {
                    if (!manualFlow) {
                      throw new Error("OAuth flow state is missing");
                    }

                    const authCode = extractAuthorizationCode(value);
                    if (!authCode) {
                      setStatus(
                        "No authorization code found. Paste the full redirect URL or raw code.",
                      );
                      return;
                    }

                    const nextConfig = await updateProviderSettings({
                      config,
                      profile,
                      answers: nextAnswers,
                      authCode,
                      flow: manualFlow,
                      paths,
                      secrets,
                    });
                    onSaved(nextConfig);
                    return;
                  }

                  if (stepIndex < steps.length - 1) {
                    setStepIndex(stepIndex + 1);
                    setStatus("Editing provider settings...");
                    return;
                  }

                  if (normalizeProviderType(nextAnswers.providerType) === "openai-codex-oauth") {
                    setPhase("oauth-pending");
                    setStatus("Starting OpenAI Codex OAuth...");
                    return;
                  }

                  const nextConfig = await updateProviderSettings({
                    config,
                    profile,
                    answers: nextAnswers,
                    authCode: null,
                    flow: null,
                    paths,
                    secrets,
                  });
                  onSaved(nextConfig);
                } catch (error) {
                  onFatalError((error as Error).message);
                }
              }}
            />
          )}
        </>
      )}
      <Text dimColor>Esc cancels settings.</Text>
    </Box>
  );
}

function Pane({
  title,
  width,
  children,
}: {
  title: string;
  width: string;
  children: string[];
}): React.JSX.Element {
  return (
    <Box borderStyle="round" flexDirection="column" width={width} paddingX={1}>
      <Text bold>{title}</Text>
      {children.length === 0 ? (
        <Text dimColor>(empty)</Text>
      ) : (
        children.map((line, index) => <Text key={`${title}-${index}`}>{line}</Text>)
      )}
    </Box>
  );
}

function renderFolderLines(folders: EmailFolder[], selectedIndex: number): string[] {
  return getVisibleItems(folders, selectedIndex, 12).map(({ item, index }) => {
    const marker = index === selectedIndex ? "›" : " ";
    return `${marker} ${clip(item.path, 30)} (${item.unseen}/${item.total})`;
  });
}

function renderMessageLines(
  messages: EmailPreview[],
  selectedIndex: number,
): string[] {
  return getVisibleItems(messages, selectedIndex, 12).map(({ item, index }) => {
    const marker = index === selectedIndex ? "›" : " ";
    return `${marker} ${clip(item.subject, 28)} | ${clip(item.from, 20)}`;
  });
}

function renderDetailLines(
  message: EmailContent | null,
  classification: ClassificationResult | null,
): string[] {
  if (!message) {
    return ["No message selected"];
  }

  const lines = [
    message.subject,
    message.from,
    new Date(message.date).toLocaleString(),
    "",
    "Snippet:",
    clip(message.snippet || "(empty)", 220),
  ];

  if (classification) {
    lines.push(
      "",
      "Classification:",
      `Category: ${classification.category.name}`,
      `Confidence: ${classification.confidence.toFixed(2)}`,
      `Reason: ${clip(classification.reason, 200)}`,
      `Action: ${describeAction(classification)}`,
    );
  } else {
    lines.push("", "Classification:", "Press c to classify.");
  }

  return lines;
}

function renderHistoryLines(historyEntries: HistoryEntry[]): string[] {
  if (historyEntries.length === 0) {
    return ["No actions yet"];
  }

  return historyEntries.slice(0, 6).map((entry) => {
    return `${new Date(entry.timestamp).toLocaleTimeString()} ${entry.categoryId} ${clip(entry.subject, 48)}`;
  });
}

function describeAction(result: ClassificationResult): string {
  switch (result.suggestedAction.type) {
    case "move":
      return `move to ${result.suggestedAction.targetFolder}`;
    case "archive":
      return `archive to ${result.suggestedAction.targetFolder}`;
    default:
      return "no mailbox change";
  }
}

async function handleSetupSubmit({
  value,
  currentStep,
  answers,
  phase,
  stepIndex,
  steps,
  manualFlow,
  paths,
  secrets,
  onComplete,
  setAnswers,
  setPhase,
  setStatus,
  setStepIndex,
  onFatalError,
}: {
  value: string;
  currentStep: SetupStep;
  answers: SetupAnswers;
  phase: SetupPhase;
  stepIndex: number;
  steps: SetupStep[];
  manualFlow: ReturnType<typeof createOAuthFlow> | null;
  paths: AppPaths;
  secrets: SecretStore;
  onComplete: (config: AppConfig) => void;
  setAnswers: React.Dispatch<React.SetStateAction<SetupAnswers>>;
  setPhase: React.Dispatch<React.SetStateAction<SetupPhase>>;
  setStatus: React.Dispatch<React.SetStateAction<string>>;
  setStepIndex: React.Dispatch<React.SetStateAction<number>>;
  onFatalError: (message: string) => void;
}): Promise<void> {
  const nextAnswers = {
    ...answers,
    [currentStep.key]: value,
  };
  setAnswers(nextAnswers);

  if (phase === "oauth-manual") {
    if (!manualFlow) {
      throw new Error("OAuth flow state is missing");
    }
    const authCode = extractAuthorizationCode(value);
    if (!authCode) {
      setStatus("No authorization code found. Paste the full redirect URL or raw code.");
      return;
    }

    await finalizeSetup({
      answers: nextAnswers,
      authCode,
      flow: manualFlow,
      paths,
      secrets,
      setStatus,
      onComplete,
    });
    return;
  }

  if (stepIndex < steps.length - 1) {
    if (currentStep.key === "providerType") {
      const normalizedProviderType = normalizeProviderType(value);
      const nextModel = defaultModelForProvider(normalizedProviderType);
      setAnswers((previous) => ({
        ...previous,
        providerType: normalizedProviderType,
        model: nextModel,
        apiKey: "",
      }));
    }

    if (currentStep.key === "model") {
      const resolvedModel = resolveModelSelection(
        normalizeProviderType(nextAnswers.providerType),
        value,
      );
      setAnswers((previous) => ({
        ...previous,
        model: resolvedModel,
      }));
    }

    if (currentStep.key === "secure") {
      setAnswers((previous) => ({
        ...previous,
        secure: value,
        imapPort:
          normalizeBoolean(value) === "y" ? "993" : previous.imapPort || "143",
      }));
    }

    setStepIndex(stepIndex + 1);
    setStatus("Setup in progress");
    return;
  }

  if (normalizeProviderType(nextAnswers.providerType) === "openai-codex-oauth") {
    setPhase("oauth-pending");
    setStatus("Starting OpenAI Codex OAuth...");
    return;
  }

  try {
    await finalizeSetup({
      answers: nextAnswers,
      authCode: null,
      flow: null,
      paths,
      secrets,
      setStatus,
      onComplete,
    });
  } catch (error) {
    onFatalError((error as Error).message);
  }
}

async function finalizeSetup({
  answers,
  authCode,
  flow,
  paths,
  secrets,
  setStatus,
  onComplete,
}: {
  answers: SetupAnswers;
  authCode: string | null;
  flow: ReturnType<typeof createOAuthFlow> | null;
  paths: AppPaths;
  secrets: SecretStore;
  setStatus: React.Dispatch<React.SetStateAction<string>>;
  onComplete: (config: AppConfig) => void;
}): Promise<void> {
  setStatus("Saving configuration...");
  const providerType = normalizeProviderType(answers.providerType);
  const profileId = createProfileId(answers.profileName);
  const imapPasswordSecretId = `${profileId}-imap-password`;
  await secrets.writeSecret(imapPasswordSecretId, answers.password);
  const selectedModel = resolveModelSelection(providerType, answers.model);

  let provider: ProviderConfig;
  if (providerType === "anthropic") {
    const secretId = `${profileId}-anthropic-api-key`;
    await secrets.writeSecret(secretId, answers.apiKey);
    provider = {
      id: `${profileId}-anthropic`,
      label: "Anthropic",
      type: "anthropic",
      model: selectedModel,
      apiKeySecretId: secretId,
    };
  } else if (providerType === "openai-codex-oauth") {
    if (!authCode || !flow) {
      throw new Error("OpenAI Codex OAuth requires an authorization code");
    }

    const tokens = await exchangeAuthorizationCode(
      authCode,
      flow.verifier,
      flow.redirectUri,
    );
    const secretId = `${profileId}-openai-codex-oauth`;
    await secrets.writeSecret(secretId, tokens);
    provider = {
      id: `${profileId}-openai-codex`,
      label: "OpenAI Codex OAuth",
      type: "openai-codex-oauth",
      model: selectedModel,
      tokenSecretId: secretId,
      callbackPort: parsePort(answers.callbackPort, 1455),
      baseUrl: OPENAI_CODEX_BASE_URL,
    };
  } else {
    const secretId = `${profileId}-openai-api-key`;
    await secrets.writeSecret(secretId, answers.apiKey);
    provider = {
      id: `${profileId}-openai-platform`,
      label: "OpenAI Platform",
      type: "openai-platform",
      model: selectedModel,
      apiKeySecretId: secretId,
    };
  }

  const profile: ProfileConfig = {
    id: profileId,
    name: answers.profileName.trim() || "Primary mailbox",
    defaultMode: "suggest-and-confirm",
    privacyMode: "metadata-first",
    imap: {
      host: answers.imapHost.trim(),
      port: parsePort(answers.imapPort, normalizeBoolean(answers.secure) === "y" ? 993 : 143),
      secure: normalizeBoolean(answers.secure) === "y",
      username: answers.username.trim(),
      passwordSecretId: imapPasswordSecretId,
      defaultFolder: "INBOX",
      archiveFolder: "Archive",
    },
    activeProviderId: provider.id,
    providers: [provider],
    categories: defaultCategories(),
  };

  const config = createDefaultConfig(profile);
  await saveConfig(paths, config);
  setStatus("Setup complete");
  onComplete(config);
}

async function refreshFolders({
  mailbox,
  profile,
  selectedFolderPath,
  setFolders,
  setFolderIndex,
  setMessages,
  setMessageIndex,
  setSelectedMessage,
  setClassification,
  setStatus,
}: {
  mailbox: ImapMailbox;
  profile: ProfileConfig;
  selectedFolderPath: string | undefined;
  setFolders: React.Dispatch<React.SetStateAction<EmailFolder[]>>;
  setFolderIndex: React.Dispatch<React.SetStateAction<number>>;
  setMessages: React.Dispatch<React.SetStateAction<EmailPreview[]>>;
  setMessageIndex: React.Dispatch<React.SetStateAction<number>>;
  setSelectedMessage: React.Dispatch<React.SetStateAction<EmailContent | null>>;
  setClassification: React.Dispatch<
    React.SetStateAction<ClassificationResult | null>
  >;
  setStatus: React.Dispatch<React.SetStateAction<string>>;
}): Promise<void> {
  const nextFolders = await mailbox.listFolders();
  setFolders(nextFolders);
  const preferredFolder =
    nextFolders.find((folder) => folder.path === selectedFolderPath)?.path ??
    nextFolders.find((folder) => folder.path === profile.imap.defaultFolder)?.path ??
    nextFolders[0]?.path;
  const nextFolderIndex = preferredFolder
    ? nextFolders.findIndex((folder) => folder.path === preferredFolder)
    : 0;
  setFolderIndex(Math.max(0, nextFolderIndex));
  setMessages([]);
  setMessageIndex(0);
  setSelectedMessage(null);
  setClassification(null);
  setStatus(nextFolders.length === 0 ? "No folders found" : "Ready");
}

async function refreshHistory(
  history: HistoryStore,
  setHistoryEntries: React.Dispatch<React.SetStateAction<HistoryEntry[]>>,
): Promise<void> {
  const entries = await history.listRecent(6);
  setHistoryEntries(entries);
}

async function applySuggestedAction({
  classification,
  history,
  mailbox,
  message,
  mode,
  refresh,
  setStatus,
}: {
  classification: ClassificationResult | null;
  history: HistoryStore;
  mailbox: ImapMailbox | null;
  message: EmailContent | null;
  mode: AppMode;
  refresh: () => Promise<void>;
  setStatus: React.Dispatch<React.SetStateAction<string>>;
}): Promise<void> {
  try {
    if (!classification || !mailbox || !message) {
      setStatus("No classified message is selected");
      return;
    }

    if (classification.suggestedAction.type === "none") {
      setStatus("The selected classification has no mailbox action");
      return;
    }

    const result = await mailbox.applyAction(
      message.folder,
      message.uid,
      classification.suggestedAction,
    );
    await history.append({
      timestamp: nowIso(),
      folder: message.folder,
      uid: message.uid,
      subject: message.subject,
      providerId: classification.provider.providerId,
      mode,
      categoryId: classification.category.id,
      confidence: classification.confidence,
      suggestedAction: classification.suggestedAction,
      appliedAction: classification.suggestedAction,
    });
    await refresh();
    setStatus(result);
  } catch (error) {
    setStatus((error as Error).message);
  }
}

async function updateProviderSettings({
  config,
  profile,
  answers,
  authCode,
  flow,
  paths,
  secrets,
}: {
  config: AppConfig;
  profile: ProfileConfig;
  answers: ProviderSettingsAnswers;
  authCode: string | null;
  flow: ReturnType<typeof createOAuthFlow> | null;
  paths: AppPaths;
  secrets: SecretStore;
}): Promise<AppConfig> {
  const providerType = normalizeProviderType(answers.providerType);
  const selectedModel = resolveModelSelection(providerType, answers.model);
  let provider: ProviderConfig;

  if (providerType === "anthropic") {
    const secretId = `${profile.id}-anthropic-api-key`;
    if (answers.apiKey.trim()) {
      await secrets.writeSecret(secretId, answers.apiKey.trim());
    } else {
      await ensureSecretExists(secrets, secretId, "Anthropic API key");
    }

    provider = {
      id: `${profile.id}-anthropic`,
      label: "Anthropic",
      type: "anthropic",
      model: selectedModel,
      apiKeySecretId: secretId,
    };
  } else if (providerType === "openai-codex-oauth") {
    if (!authCode || !flow) {
      throw new Error("OpenAI Codex OAuth requires a fresh authorization flow");
    }

    const secretId = `${profile.id}-openai-codex-oauth`;
    const tokens = await exchangeAuthorizationCode(
      authCode,
      flow.verifier,
      flow.redirectUri,
    );
    await secrets.writeSecret(secretId, tokens);
    provider = {
      id: `${profile.id}-openai-codex`,
      label: "OpenAI Codex OAuth",
      type: "openai-codex-oauth",
      model: selectedModel,
      tokenSecretId: secretId,
      callbackPort: parsePort(answers.callbackPort, 1455),
      baseUrl: OPENAI_CODEX_BASE_URL,
    };
  } else {
    const secretId = `${profile.id}-openai-api-key`;
    if (answers.apiKey.trim()) {
      await secrets.writeSecret(secretId, answers.apiKey.trim());
    } else {
      await ensureSecretExists(secrets, secretId, "OpenAI API key");
    }

    provider = {
      id: `${profile.id}-openai-platform`,
      label: "OpenAI Platform",
      type: "openai-platform",
      model: selectedModel,
      apiKeySecretId: secretId,
    };
  }

  const updatedProfile = upsertActiveProvider(profile, provider);
  const nextConfig: AppConfig = {
    ...config,
    profiles: config.profiles.map((candidate) =>
      candidate.id === profile.id ? updatedProfile : candidate,
    ),
  };
  await saveConfig(paths, nextConfig);
  return nextConfig;
}

async function ensureSecretExists(
  secrets: SecretStore,
  secretId: string,
  label: string,
): Promise<void> {
  const secret = await secrets.readSecret(secretId);
  if (!secret) {
    throw new Error(`${label} is required for this provider`);
  }
}

export function upsertActiveProvider(
  profile: ProfileConfig,
  provider: ProviderConfig,
): ProfileConfig {
  return {
    ...profile,
    activeProviderId: provider.id,
    providers: [provider],
  };
}

function getSetupSteps(providerType: ProviderType): SetupStep[] {
  const common: SetupStep[] = [
    {
      key: "profileName",
      label: "Profile name",
      initialValue: initialSetupAnswers.profileName,
    },
    {
      key: "imapHost",
      label: "IMAP host",
      initialValue: initialSetupAnswers.imapHost,
    },
    {
      key: "secure",
      label: "Use TLS? (y/n)",
      initialValue: initialSetupAnswers.secure,
    },
    {
      key: "imapPort",
      label: "IMAP port",
      initialValue: initialSetupAnswers.imapPort,
    },
    {
      key: "username",
      label: "IMAP username",
    },
    {
      key: "password",
      label: "IMAP app password",
      mask: "*",
    },
    {
      key: "providerType",
      label: "Provider type",
      placeholder: "openai-platform | anthropic | openai-codex-oauth",
      initialValue: initialSetupAnswers.providerType,
    },
    {
      key: "model",
      label: "Model",
      initialValue: defaultModelForProvider(providerType),
    },
  ];

  if (providerType === "openai-codex-oauth") {
    common.push({
      key: "callbackPort",
      label: "OAuth callback port",
      initialValue: initialSetupAnswers.callbackPort,
    });
  } else {
    common.push({
      key: "apiKey",
      label: providerType === "anthropic" ? "Anthropic API key" : "OpenAI API key",
      mask: "*",
    });
  }

  return common;
}

function getProviderSettingsSteps(
  providerType: ProviderType,
): ProviderSettingsStep[] {
  const steps: ProviderSettingsStep[] = [
    {
      key: "providerType",
      label: "Provider type",
      placeholder: "openai-platform | anthropic | openai-codex-oauth",
    },
    {
      key: "model",
      label: "Model",
    },
  ];

  if (providerType === "openai-codex-oauth") {
    steps.push({
      key: "callbackPort",
      label: "OAuth callback port",
      placeholder: "1455",
    });
  } else {
    steps.push({
      key: "apiKey",
      label: providerType === "anthropic" ? "Anthropic API key" : "OpenAI API key",
      placeholder: "Leave blank to keep the current saved key",
      mask: "*",
    });
  }

  return steps;
}

function normalizeProviderType(input: string): ProviderType {
  const value = input.trim().toLowerCase();
  if (value === "2" || value === "anthropic") {
    return "anthropic";
  }

  if (value === "3" || value === "openai-codex-oauth") {
    return "openai-codex-oauth";
  }

  return "openai-platform";
}

function defaultModelForProvider(providerType: ProviderType): string {
  return PROVIDER_MODEL_OPTIONS[providerType][0]?.value ?? "gpt-5.4-mini";
}

function getStepChoices(
  providerType: ProviderType,
  stepKey: keyof SetupAnswers | undefined,
): ModelOption[] {
  if (stepKey === "providerType") {
    return PROVIDER_TYPE_OPTIONS;
  }

  if (stepKey !== "model") {
    return [];
  }

  return PROVIDER_MODEL_OPTIONS[providerType];
}

export function resolveModelSelection(
  providerType: ProviderType,
  input: string,
): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return defaultModelForProvider(providerType);
  }

  const options = PROVIDER_MODEL_OPTIONS[providerType];
  const numericChoice = Number.parseInt(trimmed, 10);
  if (Number.isFinite(numericChoice) && numericChoice >= 1 && numericChoice <= options.length) {
    return options[numericChoice - 1]?.value ?? defaultModelForProvider(providerType);
  }

  const matchedOption = options.find(
    (option) => option.value.toLowerCase() === trimmed.toLowerCase(),
  );
  return matchedOption?.value ?? trimmed;
}

export function isPaneSwitchKey(
  input: string,
  key: { tab?: boolean | undefined; shift?: boolean | undefined },
): boolean {
  return key.tab === true || input === "\t";
}

export function getVisibleItems<T>(
  items: T[],
  selectedIndex: number,
  maxVisible: number,
): Array<{ item: T; index: number }> {
  if (items.length === 0 || maxVisible <= 0) {
    return [];
  }

  const safeIndex = Math.max(0, Math.min(selectedIndex, items.length - 1));
  if (items.length <= maxVisible) {
    return items.map((item, index) => ({ item, index }));
  }

  const half = Math.floor(maxVisible / 2);
  const start = Math.max(
    0,
    Math.min(safeIndex - half, items.length - maxVisible),
  );

  return items
    .slice(start, start + maxVisible)
    .map((item, offset) => ({ item, index: start + offset }));
}

function normalizeBoolean(input: string): "y" | "n" {
  const value = input.trim().toLowerCase();
  return value.startsWith("n") ? "n" : "y";
}

function parsePort(input: string, fallback: number): number {
  const parsed = Number.parseInt(input.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function extractAuthorizationCode(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const url = new URL(trimmed);
    return url.searchParams.get("code");
  } catch {
    return trimmed;
  }
}

function cycleMode(current: AppMode): AppMode {
  switch (current) {
    case "triage-only":
      return "suggest-and-confirm";
    case "suggest-and-confirm":
      return "auto-apply-safe-actions";
    default:
      return "triage-only";
  }
}
