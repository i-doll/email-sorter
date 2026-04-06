import React, { useEffect, useRef, useState } from "react";
import { Box, render, Text, useApp, useInput, useStdout } from "ink";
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
import {
  classifyMessage,
  deriveSuggestedAction,
  shouldAutoApply,
} from "./classifier.js";
import { HistoryStore } from "./history.js";
import { ImapMailbox } from "./imap.js";
import {
  buildLearningEntry,
  buildLearningEntryId,
  LearningStore,
} from "./learning.js";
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
  CategoryDefinition,
  ClassificationResult,
  EmailContent,
  EmailFolder,
  EmailPreview,
  HistoryEntry,
  ProfileConfig,
  ProviderConfig,
  ProviderType,
  SuggestedAction,
} from "./types.js";
import { clip, nowIso } from "./utils.js";

type FocusArea = "folders" | "messages" | "batch";
type SetupPhase = "form" | "oauth-pending" | "oauth-manual" | "saving";
type SettingsPhase = "form" | "oauth-pending" | "oauth-manual" | "saving";

interface TuiProps {
  paths: AppPaths;
  initialConfig: AppConfig | null;
  secrets: SecretStore;
  history: HistoryStore;
  learning: LearningStore;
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

interface BatchClassificationEntry {
  uid: number;
  folder: string;
  subject: string;
  from: string;
  date: string;
  snippet: string;
  originalCategoryId: string | null;
  originalCategoryName: string | null;
  categoryId: string | null;
  categoryName: string;
  confidence: number;
  suggestedAction: SuggestedAction;
  reviewedAction: SuggestedAction;
  reason: string;
  edited: boolean;
  status: "pending" | "applied" | "apply-failed";
  statusMessage?: string;
  classificationError?: string;
}

interface BatchTableColumnWidths {
  marker: number;
  sender: number;
  category: number;
  action: number;
  subject: number;
}

interface VisibleWindow<T> {
  visibleItems: Array<{ item: T; index: number }>;
  totalCount: number;
  selectedIndex: number;
  safeSelectedIndex: number;
  startIndex: number;
  endIndex: number;
  visibleCount: number;
  maxVisible: number;
  hasOverflow: boolean;
}

interface ScrollbarMetrics {
  thumbStart: number;
  thumbSize: number;
  trackSize: number;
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
  learning: LearningStore,
): Promise<void> {
  const instance = render(
    <EmailSorterApp
      paths={paths}
      initialConfig={initialConfig}
      secrets={secrets}
      history={history}
      learning={learning}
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
  learning,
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
      learning={learning}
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
  learning,
  secrets,
  onConfigChange,
  onFatalError,
}: {
  config: AppConfig;
  paths: AppPaths;
  history: HistoryStore;
  learning: LearningStore;
  secrets: SecretStore;
  onConfigChange: (config: AppConfig) => void;
  onFatalError: (message: string) => void;
}): React.JSX.Element {
  const { exit } = useApp();
  const { stdout } = useStdout();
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
  const [batchPromptOpen, setBatchPromptOpen] = useState(false);
  const [batchCountInput, setBatchCountInput] = useState("100");
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchApplying, setBatchApplying] = useState(false);
  const [batchResults, setBatchResults] = useState<BatchClassificationEntry[]>([]);
  const [batchResultIndex, setBatchResultIndex] = useState(0);
  const [batchReviewOpen, setBatchReviewOpen] = useState(false);
  const [batchReviewStep, setBatchReviewStep] = useState<"category" | "action">(
    "category",
  );
  const [batchReviewCategoryId, setBatchReviewCategoryId] = useState("");
  const [batchReviewActionValue, setBatchReviewActionValue] = useState("none");
  const [batchReviewChoiceIndex, setBatchReviewChoiceIndex] = useState(0);
  const mailboxRef = useRef<ImapMailbox | null>(null);
  const lastFolderPathRef = useRef<string | null>(null);
  const categories = resolveCategories(profile);
  const activeProvider = resolveProvider(profile);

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
        const folderChanged = lastFolderPathRef.current !== selectedFolder.path;
        lastFolderPathRef.current = selectedFolder.path;
        if (folderChanged) {
          setBatchResults([]);
          setBatchResultIndex(0);
          setFocus((current) => (current === "batch" ? "messages" : current));
        }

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
    if (settingsOpen || batchPromptOpen || batchReviewOpen) {
      return;
    }

    if (batchRunning || batchApplying) {
      if (key.ctrl && input === "c") {
        exit();
      }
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
      setFocus((current) => nextFocusArea(current, batchResults.length > 0));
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
        if (focus === "batch") {
          void applySelectedBatchResult();
          return;
        }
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
      case "A":
        if (focus === "batch") {
          void applyAllBatchResults();
          return;
        }
        return;
      case "m":
        setMode((current) => cycleMode(current));
        return;
      case "b":
        setBatchCountInput("100");
        setBatchPromptOpen(true);
        setStatus("Enter how many messages to classify from the current folder.");
        return;
      case "e":
        if (focus === "batch") {
          openBatchReviewEditor();
          return;
        }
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

    if (focus === "batch") {
      setBatchResultIndex((current) => {
        if (batchResults.length === 0) {
          return current;
        }
        const next =
          direction === "up"
            ? Math.max(0, current - 1)
            : Math.min(batchResults.length - 1, current + 1);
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
      const learnedPolicies = await learning.findRelevantPolicies(
        profile.id,
        selectedMessage,
      );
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
        learnedPolicies,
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

  const classifyBatch = async (requestedCount: number): Promise<void> => {
    const mailbox = mailboxRef.current;
    if (!mailbox || !selectedFolder) {
      setStatus("No folder is selected");
      return;
    }

    const batchSize = resolveBatchSize(requestedCount);
    setBatchPromptOpen(false);
    setBatchRunning(true);
    setBatchResults([]);
    setBatchResultIndex(0);
    setStatus(`Loading up to ${batchSize} messages from ${selectedFolder.path}...`);

    try {
      const previews = await mailbox.listMessages(selectedFolder.path, batchSize);
      if (previews.length === 0) {
        setStatus("Folder is empty");
        return;
      }

      const providerConfig = activeProvider;
      const provider = createProviderClient(providerConfig, secrets);
      const nextResults: BatchClassificationEntry[] = [];
      let failedCount = 0;

      for (let index = 0; index < previews.length; index += 1) {
        const preview = previews[index];
        if (!preview) {
          continue;
        }

        setStatus(
          `Classifying ${index + 1}/${previews.length}: ${clip(preview.subject, 48)}`,
        );
        try {
          const fullMessage = await mailbox.getMessage(preview.folder, preview.uid);
          const learnedPolicies = await learning.findRelevantPolicies(
            profile.id,
            fullMessage,
          );
          const result = await classifyMessage(
            provider,
            fullMessage,
            categories,
            {
              providerId: providerConfig.id,
              providerLabel: providerConfig.label,
              model: providerConfig.model,
            },
            mode,
            profile.privacyMode,
            profile.imap.archiveFolder,
            learnedPolicies,
          );
          nextResults.push({
            uid: fullMessage.uid,
            folder: fullMessage.folder,
            subject: fullMessage.subject,
            from: fullMessage.from,
            date: fullMessage.date,
            snippet: fullMessage.snippet,
            originalCategoryId: result.category.id,
            originalCategoryName: result.category.name,
            categoryId: result.category.id,
            categoryName: result.category.name,
            confidence: result.confidence,
            suggestedAction: result.suggestedAction,
            reviewedAction: result.suggestedAction,
            reason: result.reason,
            edited: false,
            status: "pending",
          });
        } catch (error) {
          failedCount += 1;
          nextResults.push({
            uid: preview.uid,
            folder: preview.folder,
            subject: preview.subject,
            from: preview.from,
            date: preview.date,
            snippet: "",
            originalCategoryId: null,
            originalCategoryName: null,
            categoryId: null,
            categoryName: "Unreviewed",
            confidence: 0,
            suggestedAction: { type: "none" },
            reviewedAction: { type: "none" },
            reason: (error as Error).message,
            edited: false,
            status: "pending",
            classificationError: (error as Error).message,
          });
        }
      }

      setBatchResults(nextResults);
      setBatchResultIndex(0);
      setFocus(nextResults.length > 0 ? "batch" : focus);
      setStatus(
        failedCount > 0
          ? `Batch classified ${nextResults.length} messages from ${selectedFolder.path} with ${failedCount} failures`
          : `Batch classified ${nextResults.length} messages from ${selectedFolder.path}`,
      );
    } catch (error) {
      setStatus((error as Error).message);
    } finally {
      setBatchRunning(false);
    }
  };

  const openBatchReviewEditor = (): void => {
    const entry = batchResults[batchResultIndex];
    if (!entry) {
      setStatus("No batch result is selected");
      return;
    }

    const initialCategoryId = entry.categoryId ?? categories[0]?.id ?? "";
    setBatchReviewCategoryId(initialCategoryId);
    setBatchReviewActionValue(serializeSuggestedAction(entry.reviewedAction));
    setBatchReviewChoiceIndex(
      Math.max(
        0,
        categories.findIndex((category) => category.id === initialCategoryId),
      ),
    );
    setBatchReviewStep("category");
    setBatchReviewOpen(true);
    setStatus("Reviewing selected batch result...");
  };

  const applySelectedBatchResult = async (): Promise<void> => {
    const entry = batchResults[batchResultIndex];
    if (!entry) {
      setStatus("No batch result is selected");
      return;
    }

    if (entry.reviewedAction.type === "none") {
      setStatus("The selected batch result has no mailbox action");
      return;
    }

    setBatchApplying(true);
    try {
      const resultMessage = await applyBatchEntry({
        entry,
        mailbox: mailboxRef.current,
        history,
        mode,
        providerId: activeProvider.id,
      });
      setBatchResults((previous) =>
        previous.map((candidate, index) =>
          index === batchResultIndex
            ? {
                ...candidate,
                status: "applied",
                statusMessage: resultMessage,
              }
            : candidate,
        ),
      );
      await refreshHistory(history, setHistoryEntries);
      if (mailboxRef.current) {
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
      setStatus(resultMessage);
    } catch (error) {
      const message = (error as Error).message;
      setBatchResults((previous) =>
        previous.map((candidate, index) =>
          index === batchResultIndex
            ? {
                ...candidate,
                status: "apply-failed",
                statusMessage: message,
              }
            : candidate,
        ),
      );
      setStatus(message);
    } finally {
      setBatchApplying(false);
    }
  };

  const applyAllBatchResults = async (): Promise<void> => {
    const actionableEntries = batchResults
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => canApplyBatchEntry(entry));

    if (actionableEntries.length === 0) {
      setStatus("No reviewed batch actions are available to apply");
      return;
    }

    setBatchApplying(true);
    let appliedCount = 0;
    let failedCount = 0;

    try {
      for (let index = 0; index < actionableEntries.length; index += 1) {
        const target = actionableEntries[index];
        if (!target) {
          continue;
        }

        setStatus(
          `Applying ${index + 1}/${actionableEntries.length}: ${clip(target.entry.subject, 48)}`,
        );
        try {
          const resultMessage = await applyBatchEntry({
            entry: target.entry,
            mailbox: mailboxRef.current,
            history,
            mode,
            providerId: activeProvider.id,
          });
          appliedCount += 1;
          setBatchResults((previous) =>
            previous.map((candidate, candidateIndex) =>
              candidateIndex === target.index
                ? {
                    ...candidate,
                    status: "applied",
                    statusMessage: resultMessage,
                  }
                : candidate,
            ),
          );
        } catch (error) {
          failedCount += 1;
          const message = (error as Error).message;
          setBatchResults((previous) =>
            previous.map((candidate, candidateIndex) =>
              candidateIndex === target.index
                ? {
                    ...candidate,
                    status: "apply-failed",
                    statusMessage: message,
                  }
                : candidate,
            ),
          );
        }
      }

      await refreshHistory(history, setHistoryEntries);
      if (mailboxRef.current) {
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
      setStatus(
        failedCount > 0
          ? `Applied ${appliedCount} batch actions with ${failedCount} failures`
          : `Applied ${appliedCount} batch actions`,
      );
    } finally {
      setBatchApplying(false);
    }
  };

  const selectedBatchResult = batchResults[batchResultIndex] ?? null;
  const folderPaneContentWidth = estimatePaneContentWidth(stdout.columns ?? 120, 0.24, 2);
  const messagePaneContentWidth = estimatePaneContentWidth(stdout.columns ?? 120, 0.36, 2);
  const batchPaneContentWidth = estimatePaneContentWidth(stdout.columns ?? 120, 1);
  const detailPaneContentWidth = estimatePaneContentWidth(stdout.columns ?? 120, 0.4, 2);
  const folderWindow = getVisibleWindow(folders, folderIndex, 12);
  const messageWindow = getVisibleWindow(messages, messageIndex, 12);
  const batchWindow = getVisibleWindow(batchResults, batchResultIndex, 10);
  const historyWindow = getVisibleWindow(historyEntries, 0, 6);
  const footerText = confirmApply
    ? "Confirm apply: y yes | n cancel"
    : batchRunning || batchApplying
      ? "Batch classification in progress..."
      : focus === "batch" && batchResults.length > 0
        ? "tab switch pane | arrows/jk move | e edit review | a apply selected | A apply all reviewed | b rerun batch | r refresh | q quit"
        : "tab switch pane | arrows/jk move | c classify | b batch classify | a apply | m cycle mode | s settings | r refresh | q quit";

  return (
    <Box flexDirection="column" padding={1}>
      <Text bold color="cyan">
        {profile.name}
      </Text>
      <Text>
        IMAP {profile.imap.username} | Provider {activeProvider.label} ({activeProvider.model})
        {" | "}Mode {mode} | Focus {focus}
      </Text>
      <Box marginTop={1} gap={1}>
        <Pane
          title={`Folders ${focus === "folders" ? "•" : ""}`}
          width="24%"
          titleRight={getScrollCountLabel(folderWindow)}
        >
          <TextLineList
            window={folderWindow}
            contentWidth={folderPaneContentWidth}
            renderLine={(item, index, width) =>
              renderFolderLine(item, index, folderIndex, width)}
          />
        </Pane>
        <Pane
          title={`Messages ${focus === "messages" ? "•" : ""}`}
          width="36%"
          titleRight={getScrollCountLabel(messageWindow)}
        >
          <TextLineList
            window={messageWindow}
            contentWidth={messagePaneContentWidth}
            renderLine={(item, index, width) =>
              renderMessageLine(item, index, messageIndex, width)}
          />
        </Pane>
        <Pane title="Detail" width="40%">
          {focus === "batch" && selectedBatchResult
            ? <BatchResultDetailView
                result={selectedBatchResult}
                contentWidth={detailPaneContentWidth}
              />
            : <MessageDetailView
                message={selectedMessage}
                classification={classification}
                contentWidth={detailPaneContentWidth}
              />}
        </Pane>
      </Box>
      <Box marginTop={1}>
        <Pane
          title={
            batchResults.length > 0
              ? `Batch Results ${focus === "batch" ? "•" : ""}`
              : "Recent Activity"
          }
          width="100%"
          titleRight={
            batchResults.length > 0
              ? getScrollCountLabel(batchWindow)
              : getScrollCountLabel(historyWindow, "end")
          }
        >
          {batchResults.length > 0
            ? <BatchResultsTable
                window={batchWindow}
                contentWidth={batchPaneContentWidth}
              />
            : <TextLineList
                window={historyWindow}
                contentWidth={batchPaneContentWidth}
                renderLine={(item, _index, width) => renderHistoryLine(item, width)}
              />}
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
      {batchPromptOpen ? (
        <BatchClassificationPrompt
          value={batchCountInput}
          onChange={setBatchCountInput}
          onCancel={() => {
            setBatchPromptOpen(false);
            setStatus("Batch classification cancelled");
          }}
          onSubmit={() => {
            void classifyBatch(resolveBatchSizeInput(batchCountInput, 100));
          }}
        />
      ) : null}
      {batchReviewOpen && selectedBatchResult ? (
        <BatchReviewEditor
          categories={categories}
          archiveFolder={profile.imap.archiveFolder}
          entry={selectedBatchResult}
          step={batchReviewStep}
          selectedChoiceIndex={batchReviewChoiceIndex}
          currentCategoryId={batchReviewCategoryId}
          currentActionValue={batchReviewActionValue}
          onStepChange={setBatchReviewStep}
          onSelectedChoiceIndexChange={setBatchReviewChoiceIndex}
          onCategoryChange={setBatchReviewCategoryId}
          onActionValueChange={setBatchReviewActionValue}
          onCancel={() => {
            setBatchReviewOpen(false);
            setStatus("Batch review closed");
          }}
          onSave={async (nextCategoryId, nextAction) => {
            const category = categories.find((candidate) => candidate.id === nextCategoryId);
            if (!category) {
              setStatus("Selected category is invalid");
              setBatchReviewOpen(false);
              return;
            }

            const selectedEntry = batchResults[batchResultIndex];
            if (!selectedEntry) {
              setBatchReviewOpen(false);
              setStatus("No batch result is selected");
              return;
            }

            const changedFromOriginal =
              selectedEntry.originalCategoryId !== category.id ||
              !isSameAction(selectedEntry.suggestedAction, nextAction);
            setBatchResults((previous) =>
              previous.map((candidate, index) => {
                if (index !== batchResultIndex) {
                  return candidate;
                }

                const edited =
                  candidate.originalCategoryId !== category.id ||
                  !isSameAction(candidate.suggestedAction, nextAction);
                const nextEntry: BatchClassificationEntry = {
                  ...candidate,
                  categoryId: category.id,
                  categoryName: category.name,
                  reviewedAction: nextAction,
                  edited,
                  status: edited ? "pending" : candidate.status,
                };
                if (edited) {
                  nextEntry.statusMessage = "Review updated";
                } else if (candidate.statusMessage) {
                  nextEntry.statusMessage = candidate.statusMessage;
                }

                return nextEntry;
              }),
            );
            if (changedFromOriginal) {
              await learning.upsert(
                buildLearningEntry({
                  profileId: profile.id,
                  folder: selectedEntry.folder,
                  uid: selectedEntry.uid,
                  subject: selectedEntry.subject,
                  from: selectedEntry.from,
                  snippet: selectedEntry.snippet,
                  originalCategoryId: selectedEntry.originalCategoryId,
                  originalCategoryName: selectedEntry.originalCategoryName,
                  originalAction: selectedEntry.suggestedAction,
                  reviewedCategoryId: category.id,
                  reviewedCategoryName: category.name,
                  reviewedAction: nextAction,
                }),
              );
            } else {
              await learning.remove(
                buildLearningEntryId(profile.id, selectedEntry.folder, selectedEntry.uid),
              );
            }
            setBatchReviewOpen(false);
            setStatus(
              changedFromOriginal
                ? "Batch review updated and added to learning memory"
                : "Batch review updated",
            );
          }}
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
  titleRight,
  width,
  children,
}: {
  title: string;
  titleRight?: string | null | undefined;
  width: string | number;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <Box borderStyle="round" flexDirection="column" width={width} paddingX={1}>
      <Box justifyContent="space-between">
        <Text bold>{title}</Text>
        {titleRight ? <Text dimColor>{titleRight}</Text> : <Text> </Text>}
      </Box>
      {children}
    </Box>
  );
}

function TextLineList<T>({
  window,
  contentWidth,
  renderLine,
}: {
  window: VisibleWindow<T>;
  contentWidth: number;
  renderLine: (item: T, index: number, width: number) => string;
}): React.JSX.Element {
  if (window.totalCount === 0) {
    return (
      <Text dimColor>(empty)</Text>
    );
  }

  const metrics = getScrollbarMetrics(window);
  const railWidth = metrics ? 1 : 0;
  const textWidth = Math.max(8, contentWidth - railWidth);

  return (
    <Box width="100%">
      <Box flexDirection="column" width={textWidth}>
        {window.visibleItems.map(({ item, index }) => (
          <Text key={`line-${index}`}>{renderLine(item, index, textWidth)}</Text>
        ))}
      </Box>
      {metrics ? (
        <ScrollRail metrics={metrics} />
      ) : null}
    </Box>
  );
}

function ScrollRail({ metrics }: { metrics: ScrollbarMetrics }): React.JSX.Element {
  return (
    <Box flexDirection="column" width={1} alignItems="center">
      {Array.from({ length: metrics.trackSize }, (_, rowIndex) => {
        const isThumb =
          rowIndex >= metrics.thumbStart &&
          rowIndex < metrics.thumbStart + metrics.thumbSize;
        return (
          <Text
            key={`rail-${rowIndex}`}
            color={isThumb ? "cyan" : "gray"}
            dimColor={!isThumb}
          >
            {isThumb ? "█" : "│"}
          </Text>
        );
      })}
    </Box>
  );
}

function renderFolderLine(
  folder: EmailFolder,
  index: number,
  selectedIndex: number,
  width: number,
): string {
  const marker = index === selectedIndex ? "›" : " ";
  return clip(`${marker} ${folder.path} (${folder.unseen}/${folder.total})`, width);
}

export function renderMessageLine(
  message: EmailPreview,
  index: number,
  selectedIndex: number,
  width: number,
): string {
  const marker = index === selectedIndex ? "›" : " ";
  const prefix = `${marker} `;
  if (width <= prefix.length + 4) {
    return clip(`${prefix}${message.subject || "(no subject)"}`, width);
  }

  const separator = " | ";
  const availableWidth = width - prefix.length - separator.length;
  const minimumSenderWidth = 8;
  const minimumSubjectWidth = 8;
  let senderWidth: number;
  let subjectWidth: number;

  if (availableWidth >= minimumSubjectWidth + minimumSenderWidth) {
    senderWidth = Math.max(minimumSenderWidth, Math.floor(availableWidth * 0.38));
    senderWidth = Math.min(senderWidth, availableWidth - minimumSubjectWidth);
    subjectWidth = availableWidth - senderWidth;
  } else {
    senderWidth = Math.max(4, Math.floor(availableWidth * 0.4));
    senderWidth = Math.min(senderWidth, availableWidth - 1);
    subjectWidth = Math.max(1, availableWidth - senderWidth);
  }

  return `${prefix}${clip(message.subject || "(no subject)", subjectWidth)}${separator}${clip(compactSenderForList(message.from), senderWidth)}`;
}

function compactSenderForList(from: string): string {
  const addressMatch = from.match(/<([^>]+)>/);
  if (addressMatch?.[1]?.trim()) {
    return addressMatch[1].trim();
  }

  return from;
}

function renderHistoryLine(entry: HistoryEntry, width: number): string {
  return clip(
    `${new Date(entry.timestamp).toLocaleTimeString()} ${entry.categoryId} ${entry.subject}`,
    width,
  );
}

export function getScrollCountLabel<T>(
  window: VisibleWindow<T>,
  mode: "selected" | "end" = "selected",
): string | null {
  if (!window.hasOverflow || window.totalCount === 0) {
    return null;
  }

  const current =
    mode === "selected"
      ? window.safeSelectedIndex + 1
      : Math.min(window.totalCount, window.endIndex + 1);
  return `${current}/${window.totalCount}`;
}

export function getScrollbarMetrics<T>(
  window: VisibleWindow<T>,
): ScrollbarMetrics | null {
  if (!window.hasOverflow || window.visibleCount <= 0) {
    return null;
  }

  const trackSize = window.visibleCount;
  const thumbSize = Math.max(
    1,
    Math.min(
      trackSize,
      Math.round((window.visibleCount / window.totalCount) * trackSize),
    ),
  );
  const maxThumbStart = Math.max(0, trackSize - thumbSize);
  const maxScroll = Math.max(1, window.totalCount - window.visibleCount);
  const thumbStart =
    maxThumbStart === 0
      ? 0
      : Math.round((window.startIndex / maxScroll) * maxThumbStart);

  return {
    thumbStart,
    thumbSize,
    trackSize,
  };
}

function BatchClassificationPrompt({
  value,
  onChange,
  onCancel,
  onSubmit,
}: {
  value: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}): React.JSX.Element {
  useInput((input, key) => {
    if (key.escape || input === "q") {
      onCancel();
    }
  });

  return (
    <Box marginTop={1} borderStyle="round" flexDirection="column" paddingX={1}>
      <Text bold color="yellow">
        Batch Classify
      </Text>
      <Text>How many messages from the current folder should be classified?</Text>
      <TextInput value={value} onChange={onChange} onSubmit={onSubmit} />
      <Text dimColor>Enter a number, then press Enter. Esc cancels.</Text>
    </Box>
  );
}

function BatchReviewEditor({
  categories,
  archiveFolder,
  entry,
  step,
  selectedChoiceIndex,
  currentCategoryId,
  currentActionValue,
  onStepChange,
  onSelectedChoiceIndexChange,
  onCategoryChange,
  onActionValueChange,
  onCancel,
  onSave,
}: {
  categories: CategoryDefinition[];
  archiveFolder: string;
  entry: BatchClassificationEntry;
  step: "category" | "action";
  selectedChoiceIndex: number;
  currentCategoryId: string;
  currentActionValue: string;
  onStepChange: (step: "category" | "action") => void;
  onSelectedChoiceIndexChange: (index: number) => void;
  onCategoryChange: (categoryId: string) => void;
  onActionValueChange: (value: string) => void;
  onCancel: () => void;
  onSave: (categoryId: string, action: SuggestedAction) => Promise<void> | void;
}): React.JSX.Element {
  const categoryChoices = categories.map((category) => ({
    value: category.id,
    label: `${category.name} - ${clip(category.description, 48)}`,
  }));
  const selectedCategory =
    categories.find((category) => category.id === currentCategoryId) ?? categories[0];
  const actionChoices = buildBatchActionChoices(selectedCategory, archiveFolder);
  const currentChoices = step === "category" ? categoryChoices : actionChoices;
  const selectedValue =
    step === "category" ? currentCategoryId : currentActionValue;
  const currentChoiceValuesKey = currentChoices.map((choice) => choice.value).join("\u0000");

  useEffect(() => {
    onSelectedChoiceIndexChange(resolveChoiceIndex(currentChoices, selectedValue));
  }, [
    currentChoiceValuesKey,
    onSelectedChoiceIndexChange,
    selectedValue,
  ]);

  useInput((input, key) => {
    if (key.escape || input === "q") {
      onCancel();
      return;
    }

    if ((key.leftArrow || input === "h") && step === "action") {
      onStepChange("category");
      return;
    }

    if (key.upArrow || input === "k") {
      onSelectedChoiceIndexChange(Math.max(0, selectedChoiceIndex - 1));
      return;
    }

    if (key.downArrow || input === "j") {
      onSelectedChoiceIndexChange(
        Math.min(currentChoices.length - 1, selectedChoiceIndex + 1),
      );
      return;
    }

    if (key.return) {
      const choice = currentChoices[selectedChoiceIndex];
      if (!choice) {
        return;
      }

      if (step === "category") {
        const nextCategory =
          categories.find((category) => category.id === choice.value) ?? categories[0];
        if (!nextCategory) {
          onCancel();
          return;
        }

        onCategoryChange(nextCategory.id);
        onActionValueChange(
          serializeSuggestedAction(
            deriveSuggestedAction(nextCategory, archiveFolder),
          ),
        );
        onStepChange("action");
        return;
      }

      void onSave(currentCategoryId, parseSuggestedActionChoice(choice.value));
    }
  });

  return (
    <Box marginTop={1} borderStyle="round" flexDirection="column" paddingX={1}>
      <Text bold color="yellow">
        Review Batch Result
      </Text>
      <Text dimColor>{clip(entry.subject, 72)}</Text>
      <Text>{step === "category" ? "Choose classification" : "Choose mailbox action"}</Text>
      {currentChoices.map((choice, index) => (
        <Text
          key={choice.value}
          {...(index === selectedChoiceIndex ? { color: "cyan" as const } : {})}
        >
          {index === selectedChoiceIndex ? "›" : " "} {index + 1}. {choice.label}
        </Text>
      ))}
      <Text dimColor>
        Use up/down or j/k, Enter to confirm, Esc to cancel.
        {step === "action" ? " Left arrow or h goes back." : ""}
      </Text>
    </Box>
  );
}

function MessageDetailView({
  message,
  classification,
  contentWidth,
}: {
  message: EmailContent | null;
  classification: ClassificationResult | null;
  contentWidth: number;
}): React.JSX.Element {
  if (!message) {
    return <Text dimColor>No message selected</Text>;
  }

  const classificationColor = classification
    ? getClassificationColor(
        classification.category.id,
        classification.category.name,
        classification.suggestedAction,
      )
    : undefined;

  return (
    <Box flexDirection="column">
      <Text bold>{clip(message.subject || "(no subject)", contentWidth)}</Text>
      <DetailField label="Sender">
        <SenderValue from={message.from} width={contentWidth - 8} />
      </DetailField>
      <DetailField label="Date">
        <Text dimColor>{new Date(message.date).toLocaleString()}</Text>
      </DetailField>
      <Spacer />
      <DetailField label="Snippet" multiline>
        <Text>{clip(message.snippet || "(empty)", Math.max(160, contentWidth * 3))}</Text>
      </DetailField>
      <Spacer />
      {classification ? (
        <>
          <DetailField label="Category">
            <CategoryValue
              categoryId={classification.category.id}
              categoryName={classification.category.name}
            />
          </DetailField>
          <DetailField label="Confidence">
            <Text color={getConfidenceColor(classification.confidence)}>
              {classification.confidence.toFixed(2)}
            </Text>
          </DetailField>
          <DetailField label="Action">
            <ActionValue
              action={classification.suggestedAction}
              color={classificationColor}
            />
          </DetailField>
          <DetailField label="Reason" multiline>
            <Text>{clip(classification.reason, Math.max(160, contentWidth * 3))}</Text>
          </DetailField>
        </>
      ) : (
        <DetailField label="Classification">
          <Text color="yellow">Press c to classify.</Text>
        </DetailField>
      )}
    </Box>
  );
}

function BatchResultDetailView({
  result,
  contentWidth,
}: {
  result: BatchClassificationEntry;
  contentWidth: number;
}): React.JSX.Element {
  const classificationColor = getClassificationColor(
    result.categoryId,
    result.categoryName,
    result.reviewedAction,
  );

  return (
    <Box flexDirection="column">
      <Text bold>{clip(result.subject || "(no subject)", contentWidth)}</Text>
      <DetailField label="Sender">
        <SenderValue from={result.from} width={contentWidth - 8} />
      </DetailField>
      <DetailField label="Date">
        <Text dimColor>{new Date(result.date).toLocaleString()}</Text>
      </DetailField>
      <Spacer />
      <DetailField label="Category">
        <CategoryValue
          categoryId={result.categoryId}
          categoryName={result.categoryName}
        />
      </DetailField>
      <DetailField label="Confidence">
        <Text color={getConfidenceColor(result.confidence)}>
          {result.confidence.toFixed(2)}
        </Text>
      </DetailField>
      <DetailField label="Suggested">
        <ActionValue action={result.suggestedAction} color={classificationColor} />
      </DetailField>
      <DetailField label="Reviewed">
        <ActionValue action={result.reviewedAction} color={classificationColor} />
      </DetailField>
      <DetailField label="Status">
        <Text color={getBatchStatusColor(result)}>{describeBatchStatus(result)}</Text>
      </DetailField>
      <Spacer />
      <DetailField label="Reason" multiline>
        <Text>{clip(result.reason, Math.max(160, contentWidth * 3))}</Text>
      </DetailField>
      {result.statusMessage ? (
        <>
          <Spacer />
          <DetailField label="Status Msg" multiline>
            <Text color={getBatchStatusColor(result)}>
              {clip(result.statusMessage, Math.max(160, contentWidth * 3))}
            </Text>
          </DetailField>
        </>
      ) : null}
    </Box>
  );
}

function BatchResultsTable({
  window,
  contentWidth,
}: {
  window: VisibleWindow<BatchClassificationEntry>;
  contentWidth: number;
}): React.JSX.Element {
  const metrics = getScrollbarMetrics(window);
  const railWidth = metrics ? 1 : 0;
  const columnWidths = getBatchTableColumnWidths(Math.max(32, contentWidth - railWidth));
  const visibleResults = window.visibleItems;

  return (
    <Box width="100%">
      <Box flexDirection="column" width={contentWidth - railWidth}>
        <BatchResultsHeader columnWidths={columnWidths} />
        {visibleResults.length === 0 ? (
          <Text dimColor>(empty)</Text>
        ) : (
          visibleResults.map(({ item, index }) => (
            <BatchResultRow
              key={`${item.folder}-${item.uid}`}
              entry={item}
              isSelected={index === window.safeSelectedIndex}
              columnWidths={columnWidths}
            />
          ))
        )}
      </Box>
      {metrics ? <ScrollRail metrics={metrics} /> : null}
    </Box>
  );
}

function BatchResultsHeader({
  columnWidths,
}: {
  columnWidths: BatchTableColumnWidths;
}): React.JSX.Element {
  return (
    <Box width="100%">
      <TableHeaderCell width={columnWidths.marker}>Sel</TableHeaderCell>
      <TableHeaderCell width={columnWidths.subject}>Subject</TableHeaderCell>
      <TableHeaderCell width={columnWidths.sender}>Sender</TableHeaderCell>
      <TableHeaderCell width={columnWidths.category}>Category</TableHeaderCell>
      <TableHeaderCell width={columnWidths.action}>Action</TableHeaderCell>
    </Box>
  );
}

function BatchResultRow({
  entry,
  isSelected,
  columnWidths,
}: {
  entry: BatchClassificationEntry;
  isSelected: boolean;
  columnWidths: BatchTableColumnWidths;
}): React.JSX.Element {
  const markerColor = isSelected ? "cyan" : getBatchStatusColor(entry);
  const classificationColor = getClassificationColor(
    entry.categoryId,
    entry.categoryName,
    entry.reviewedAction,
  );

  return (
    <Box width="100%">
      <TableCell width={columnWidths.marker}>
        <Text color={markerColor} bold={isSelected}>
          {clip(`${isSelected ? "›" : " "} ${batchStatusPrefix(entry)}`, columnWidths.marker)}
        </Text>
      </TableCell>
      <TableCell width={columnWidths.subject}>
        <Text bold={isSelected}>{clip(entry.subject || "(no subject)", columnWidths.subject)}</Text>
      </TableCell>
      <TableCell width={columnWidths.sender}>
        <SenderValue from={entry.from} width={columnWidths.sender} />
      </TableCell>
      <TableCell width={columnWidths.category}>
        <CategoryValue
          categoryId={entry.categoryId}
          categoryName={clip(entry.categoryName, columnWidths.category)}
        />
      </TableCell>
      <TableCell width={columnWidths.action}>
        <ActionValue
          action={entry.reviewedAction}
          color={classificationColor}
          width={columnWidths.action}
        />
      </TableCell>
    </Box>
  );
}

function TableHeaderCell({
  width,
  children,
}: {
  width: number;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <Box width={width}>
      <Text dimColor bold>
        {children}
      </Text>
    </Box>
  );
}

function TableCell({
  width,
  children,
}: {
  width: number;
  children: React.ReactNode;
}): React.JSX.Element {
  return <Box width={width}>{children}</Box>;
}

function DetailField({
  label,
  children,
  multiline = false,
}: {
  label: string;
  children: React.ReactNode;
  multiline?: boolean;
}): React.JSX.Element {
  if (multiline) {
    return (
      <Box flexDirection="column">
        <Text color="cyan" bold>
          {label}
        </Text>
        {children}
      </Box>
    );
  }

  return (
    <Text>
      <Text color="cyan" bold>
        {`${label}: `}
      </Text>
      {children}
    </Text>
  );
}

function Spacer(): React.JSX.Element {
  return <Text> </Text>;
}

function SenderValue({
  from,
  width,
}: {
  from: string;
  width: number;
}): React.JSX.Element {
  return <Text color={getSenderColor(from)}>{clip(from || "(unknown sender)", width)}</Text>;
}

function CategoryValue({
  categoryId,
  categoryName,
}: {
  categoryId: string | null;
  categoryName: string;
}): React.JSX.Element {
  return (
    <Text color={getCategoryColor(categoryId, categoryName)}>
      {categoryName || "Unreviewed"}
    </Text>
  );
}

function ActionValue({
  action,
  color,
  width,
}: {
  action: SuggestedAction;
  color?: string | undefined;
  width?: number | undefined;
}): React.JSX.Element {
  const value = describeSuggestedAction(action);
  return (
    <Text color={color ?? getActionColor(action)}>
      {width ? clip(value, width) : value}
    </Text>
  );
}

export function estimatePaneContentWidth(
  totalWidth: number,
  widthFraction: number,
  gapColumns = 0,
): number {
  const rootPadding = 2;
  const paneChrome = 4;
  const available = Math.max(24, totalWidth - rootPadding - gapColumns);
  return Math.max(20, Math.floor(available * widthFraction) - paneChrome);
}

export function getBatchTableColumnWidths(totalWidth: number): BatchTableColumnWidths {
  const safeWidth = Math.max(64, totalWidth);
  const marker = 6;
  const sender = Math.min(32, Math.max(20, Math.floor(safeWidth * 0.24)));
  const category = Math.min(18, Math.max(12, Math.floor(safeWidth * 0.15)));
  const action = Math.min(28, Math.max(18, Math.floor(safeWidth * 0.25)));
  const subject = Math.max(18, safeWidth - marker - sender - category - action);

  return {
    marker,
    sender,
    category,
    action,
    subject,
  };
}

export function normalizeSenderDomain(from: string): string | null {
  const match = from.match(/<([^>]+)>/) ?? from.match(/([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i);
  const email = match?.[1]?.trim().toLowerCase();
  if (!email || !email.includes("@")) {
    return null;
  }

  const domain = email.split("@")[1]?.trim().toLowerCase();
  return domain || null;
}

export function getStableAccentColor(seed: string | null | undefined): string {
  const palette = ["cyan", "green", "magenta", "yellow", "blue", "red"];
  if (!seed) {
    return "white";
  }

  let hash = 0;
  for (const char of seed) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }

  return palette[hash % palette.length] ?? "white";
}

export function getSenderColor(from: string): string {
  return getStableAccentColor(normalizeSenderDomain(from));
}

export function getCategoryColor(
  categoryId: string | null,
  categoryName: string,
): string {
  return getStableAccentColor(categoryId ?? categoryName);
}

export function getClassificationColor(
  categoryId: string | null,
  categoryName: string,
  action: SuggestedAction,
): string {
  if (categoryId || categoryName) {
    return getCategoryColor(categoryId, categoryName);
  }

  return getActionColor(action);
}

export function getActionColor(action: SuggestedAction): string {
  switch (action.type) {
    case "move":
      return "cyan";
    case "archive":
      return "yellow";
    default:
      return "gray";
  }
}

export function getConfidenceColor(confidence: number): string {
  if (confidence >= 0.88) {
    return "green";
  }

  if (confidence >= 0.65) {
    return "yellow";
  }

  return "red";
}

function describeSuggestedAction(action: SuggestedAction): string {
  switch (action.type) {
    case "move":
      return `move to ${action.targetFolder ?? "(missing target)"}`;
    case "archive":
      return `archive to ${action.targetFolder ?? "(missing target)"}`;
    default:
      return "no mailbox change";
  }
}

function describeBatchStatus(entry: BatchClassificationEntry): string {
  if (entry.status === "applied") {
    return "applied";
  }

  if (entry.status === "apply-failed") {
    return "apply failed";
  }

  if (entry.classificationError) {
    return entry.edited ? "reviewed after provider failure" : "needs review";
  }

  return entry.edited ? "review updated" : "pending";
}

export function getBatchStatusColor(entry: {
  status: BatchClassificationEntry["status"];
  edited: boolean;
  classificationError?: string;
}): string {
  if (entry.status === "applied") {
    return "green";
  }

  if (entry.status === "apply-failed") {
    return "red";
  }

  if (entry.classificationError) {
    return entry.edited ? "magenta" : "red";
  }

  return entry.edited ? "magenta" : "white";
}

function batchStatusPrefix(entry: BatchClassificationEntry): string {
  if (entry.status === "applied") {
    return "[ok]";
  }

  if (entry.status === "apply-failed") {
    return "[!]";
  }

  if (entry.classificationError) {
    return entry.edited ? "[~]" : "[x]";
  }

  return entry.edited ? "[~]" : "[ ]";
}

export function buildBatchActionChoices(
  category: CategoryDefinition | undefined,
  archiveFolder: string,
): Array<{ value: string; label: string }> {
  const options = [
    {
      value: "none",
      label: "No mailbox change",
    },
  ];

  if (category?.targetFolder) {
    options.push({
      value: `move:${category.targetFolder}`,
      label: `Move to ${category.targetFolder}`,
    });
  }

  options.push({
    value: `archive:${archiveFolder}`,
    label: `Archive to ${archiveFolder}`,
  });

  return options;
}

export function resolveChoiceIndex(
  choices: Array<{ value: string }>,
  selectedValue: string,
): number {
  const matchedIndex = choices.findIndex((choice) => choice.value === selectedValue);
  return matchedIndex >= 0 ? matchedIndex : 0;
}

export function serializeSuggestedAction(action: SuggestedAction): string {
  switch (action.type) {
    case "move":
      return `move:${action.targetFolder ?? ""}`;
    case "archive":
      return `archive:${action.targetFolder ?? ""}`;
    default:
      return "none";
  }
}

export function parseSuggestedActionChoice(value: string): SuggestedAction {
  if (value === "none") {
    return { type: "none" };
  }

  if (value.startsWith("move:")) {
    return {
      type: "move",
      targetFolder: value.slice("move:".length),
    };
  }

  if (value.startsWith("archive:")) {
    return {
      type: "archive",
      targetFolder: value.slice("archive:".length),
    };
  }

  return { type: "none" };
}

function isSameAction(left: SuggestedAction, right: SuggestedAction): boolean {
  return left.type === right.type && left.targetFolder === right.targetFolder;
}

function canApplyBatchEntry(entry: BatchClassificationEntry): boolean {
  return entry.reviewedAction.type !== "none" && entry.status !== "applied";
}

async function applyBatchEntry({
  entry,
  mailbox,
  history,
  mode,
  providerId,
}: {
  entry: BatchClassificationEntry;
  mailbox: ImapMailbox | null;
  history: HistoryStore;
  mode: AppMode;
  providerId: string;
}): Promise<string> {
  if (!mailbox) {
    throw new Error("Mailbox connection is not available");
  }

  const result = await mailbox.applyAction(
    entry.folder,
    entry.uid,
    entry.reviewedAction,
  );
  await history.append({
    timestamp: nowIso(),
    folder: entry.folder,
    uid: entry.uid,
    subject: entry.subject,
    providerId,
    mode,
    categoryId: entry.categoryId ?? "manual-review",
    confidence: entry.confidence,
    suggestedAction: entry.suggestedAction,
    appliedAction: entry.reviewedAction,
  });
  return result;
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

export function nextFocusArea(
  current: FocusArea,
  hasBatchResults: boolean,
): FocusArea {
  if (!hasBatchResults) {
    return current === "folders" ? "messages" : "folders";
  }

  switch (current) {
    case "folders":
      return "messages";
    case "messages":
      return "batch";
    default:
      return "folders";
  }
}

export function getVisibleWindow<T>(
  items: T[],
  selectedIndex: number,
  maxVisible: number,
): VisibleWindow<T> {
  if (items.length === 0 || maxVisible <= 0) {
    return {
      visibleItems: [],
      totalCount: items.length,
      selectedIndex,
      safeSelectedIndex: 0,
      startIndex: 0,
      endIndex: -1,
      visibleCount: 0,
      maxVisible,
      hasOverflow: false,
    };
  }

  const safeIndex = Math.max(0, Math.min(selectedIndex, items.length - 1));
  if (items.length <= maxVisible) {
    const visibleItems = items.map((item, index) => ({ item, index }));
    return {
      visibleItems,
      totalCount: items.length,
      selectedIndex,
      safeSelectedIndex: safeIndex,
      startIndex: 0,
      endIndex: visibleItems.length - 1,
      visibleCount: visibleItems.length,
      maxVisible,
      hasOverflow: false,
    };
  }

  const half = Math.floor(maxVisible / 2);
  const start = Math.max(
    0,
    Math.min(safeIndex - half, items.length - maxVisible),
  );
  const visibleItems = items
    .slice(start, start + maxVisible)
    .map((item, offset) => ({ item, index: start + offset }));

  return {
    visibleItems,
    totalCount: items.length,
    selectedIndex,
    safeSelectedIndex: safeIndex,
    startIndex: start,
    endIndex: start + visibleItems.length - 1,
    visibleCount: visibleItems.length,
    maxVisible,
    hasOverflow: true,
  };
}

export function getVisibleItems<T>(
  items: T[],
  selectedIndex: number,
  maxVisible: number,
): Array<{ item: T; index: number }> {
  return getVisibleWindow(items, selectedIndex, maxVisible).visibleItems;
}

export function resolveBatchSizeInput(input: string, fallback: number): number {
  const parsed = Number.parseInt(input.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }

  return resolveBatchSize(parsed);
}

function resolveBatchSize(count: number): number {
  return Math.max(1, Math.min(500, Math.floor(count)));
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
