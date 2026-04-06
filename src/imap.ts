import { ImapFlow } from "imapflow";
import type { ListResponse } from "imapflow";
import { simpleParser } from "mailparser";
import type { EmailContent, EmailFolder, EmailPreview, ImapSettings, SuggestedAction } from "./types.js";
import { clip, normalizeText } from "./utils.js";

type FolderRef = Pick<ListResponse, "path" | "name" | "delimiter">;

function formatAddress(entry: unknown): string {
  if (!Array.isArray(entry) || entry.length === 0) {
    return "(unknown sender)";
  }

  return entry
    .map((item) => {
      if (!item || typeof item !== "object") {
        return "";
      }
      const name = "name" in item && typeof item.name === "string" ? item.name : "";
      const address =
        "address" in item && typeof item.address === "string" ? item.address : "";
      return name ? `${name} <${address}>` : address;
    })
    .filter(Boolean)
    .join(", ");
}

export class ImapMailbox {
  private client: ImapFlow | null = null;
  private folderRefsCache: FolderRef[] | null = null;

  constructor(
    private readonly settings: ImapSettings,
    private readonly password: string,
  ) {}

  private getClient(): ImapFlow {
    if (!this.client) {
      this.client = new ImapFlow({
        host: this.settings.host,
        port: this.settings.port,
        secure: this.settings.secure,
        logger: false,
        auth: {
          user: this.settings.username,
          pass: this.password,
        },
      });
    }

    return this.client;
  }

  async connect(): Promise<void> {
    await this.getClient().connect();
  }

  async disconnect(): Promise<void> {
    if (!this.client) {
      return;
    }

    await this.client.logout().catch(() => undefined);
    this.client = null;
    this.folderRefsCache = null;
  }

  async listFolders(): Promise<EmailFolder[]> {
    const client = this.getClient();
    const folders = await this.listFolderRefs(true);
    const result: EmailFolder[] = [];

    for (const folder of folders) {
      const status = await client.status(folder.path, {
        messages: true,
        unseen: true,
      });
      result.push({
        path: folder.path,
        name: folder.name,
        total: status.messages ?? 0,
        unseen: status.unseen ?? 0,
      });
    }

    return result.sort((left, right) => left.path.localeCompare(right.path));
  }

  async listMessages(folder: string, limit = 25): Promise<EmailPreview[]> {
    const client = this.getClient();
    const lock = await client.getMailboxLock(folder);
    try {
      const exists = client.mailbox ? client.mailbox.exists ?? 0 : 0;
      if (exists === 0) {
        return [];
      }

      const start = Math.max(1, exists - limit + 1);
      const messages: EmailPreview[] = [];
      for await (const message of client.fetch(`${start}:*`, {
        uid: true,
        envelope: true,
        flags: true,
        internalDate: true,
      })) {
        messages.push({
          uid: message.uid ?? 0,
          folder,
          subject: message.envelope?.subject ?? "(no subject)",
          from: formatAddress(message.envelope?.from),
          date: toIsoString(message.internalDate),
          flags: [...(message.flags ?? [])],
        });
      }

      return messages.reverse();
    } finally {
      lock.release();
    }
  }

  async getMessage(folder: string, uid: number): Promise<EmailContent> {
    const client = this.getClient();
    const lock = await client.getMailboxLock(folder);
    try {
      const message = await client.fetchOne(
        String(uid),
        {
          uid: true,
          envelope: true,
          flags: true,
          internalDate: true,
          source: true,
        },
        { uid: true },
      );

      if (!message || !message.source) {
        throw new Error(`Message ${uid} was not found in ${folder}`);
      }

      const parsed = await simpleParser(message.source);
      const text = normalizeText(parsed.text ?? "");
      return {
        uid: message.uid ?? uid,
        folder,
        subject: parsed.subject ?? message.envelope?.subject ?? "(no subject)",
        from:
          parsed.from?.text ??
          formatAddress(message.envelope?.from),
        date: toIsoString(message.internalDate),
        flags: [...(message.flags ?? [])],
        snippet: clip(text, 400),
        text,
      };
    } finally {
      lock.release();
    }
  }

  async ensureFolder(path: string): Promise<void> {
    const client = this.getClient();
    const folders = await this.listFolderRefs();
    if (folders.some((folder) => folder.path === path)) {
      return;
    }

    await client.mailboxCreate(path);
    await this.listFolderRefs(true);
  }

  async applyAction(
    folder: string,
    uid: number,
    action: SuggestedAction,
  ): Promise<string> {
    if (action.type === "none") {
      return "No mailbox change applied";
    }

    const target = action.targetFolder;
    if (!target) {
      throw new Error("Target folder is required for move/archive actions");
    }

    const client = this.getClient();
    const targetPath = await this.resolveTargetFolderPath(folder, target);
    await this.ensureFolder(targetPath);
    const lock = await client.getMailboxLock(folder);
    try {
      const result = await client.messageMove(String(uid), targetPath, { uid: true });
      if (!result) {
        throw new Error(`Failed to move message to ${targetPath}`);
      }

      return targetPath === this.settings.archiveFolder || action.type === "archive"
        ? `Archived to ${targetPath}`
        : `Moved to ${targetPath}`;
    } finally {
      lock.release();
    }
  }

  private async resolveTargetFolderPath(
    sourceFolder: string,
    targetFolder: string,
  ): Promise<string> {
    const normalizedTarget = targetFolder.trim();
    if (!normalizedTarget) {
      return targetFolder;
    }

    const folders = await this.listFolderRefs();
    const exactMatch = findFolderByPath(folders, normalizedTarget);
    if (exactMatch) {
      return exactMatch.path;
    }

    const inboxScopedMatch = resolveInboxScopedFolder(
      folders,
      this.settings.defaultFolder,
      normalizedTarget,
    );
    if (inboxScopedMatch) {
      return inboxScopedMatch;
    }

    const uniqueNameMatch = resolveUniqueFolderByName(folders, normalizedTarget);
    if (uniqueNameMatch) {
      return uniqueNameMatch;
    }

    const sourceScopedMatch = resolveSourceScopedFolder(
      folders,
      sourceFolder,
      normalizedTarget,
    );
    if (sourceScopedMatch) {
      return sourceScopedMatch;
    }

    return normalizedTarget;
  }

  private async listFolderRefs(forceRefresh = false): Promise<FolderRef[]> {
    if (this.folderRefsCache && !forceRefresh) {
      return this.folderRefsCache;
    }

    const client = this.getClient();
    const folders = (await client.list())
      .filter((folder): folder is ListResponse => Boolean(folder.path))
      .map((folder) => ({
        path: folder.path,
        name: folder.name,
        delimiter: folder.delimiter,
      }));
    this.folderRefsCache = folders;
    return folders;
  }
}

function findFolderByPath(
  folders: FolderRef[],
  path: string,
): FolderRef | undefined {
  const normalizedPath = path.toLowerCase();
  return folders.find((folder) => folder.path.toLowerCase() === normalizedPath);
}

function resolveUniqueFolderByName(
  folders: FolderRef[],
  targetFolder: string,
): string | undefined {
  const matches = folders.filter(
    (folder) =>
      folder.name?.toLowerCase() === targetFolder.toLowerCase() ||
      folder.path.toLowerCase() === targetFolder.toLowerCase(),
  );
  return matches.length === 1 ? matches[0]?.path : undefined;
}

function inferDelimiter(
  folders: FolderRef[],
  baseFolder: string,
): string | undefined {
  const base = findFolderByPath(folders, baseFolder);
  if (base?.delimiter) {
    return base.delimiter;
  }

  for (const delimiter of ["/", "."]) {
    if (
      folders.some(
        (folder) =>
          folder.path.toLowerCase().startsWith(`${baseFolder.toLowerCase()}${delimiter}`),
      )
    ) {
      return delimiter;
    }
  }

  return undefined;
}

export function resolveInboxScopedFolder(
  folders: FolderRef[],
  defaultFolder: string,
  targetFolder: string,
): string | undefined {
  const normalizedDefault = defaultFolder.trim();
  const normalizedTarget = targetFolder.trim();
  if (!normalizedDefault || !normalizedTarget) {
    return undefined;
  }

  const exactTarget = normalizedTarget.toLowerCase();
  if (
    folders.some(
      (folder) => folder.path?.toLowerCase() === exactTarget,
    )
  ) {
    return normalizedTarget;
  }

  const filtered = folders.filter(
    (folder): folder is FolderRef & { path: string } => Boolean(folder.path),
  );
  const delimiter = inferDelimiter(filtered, normalizedDefault);
  if (!delimiter || normalizedTarget.includes(delimiter)) {
    return undefined;
  }

  const candidate = `${normalizedDefault}${delimiter}${normalizedTarget}`;
  return findFolderByPath(filtered, candidate)?.path ?? candidate;
}

function resolveSourceScopedFolder(
  folders: FolderRef[],
  sourceFolder: string,
  targetFolder: string,
): string | undefined {
  const source = findFolderByPath(folders, sourceFolder);
  const delimiter = source?.delimiter;
  if (!source?.path || !delimiter || targetFolder.includes(delimiter)) {
    return undefined;
  }

  const parentPath = source.path.includes(delimiter)
    ? source.path.split(delimiter).slice(0, -1).join(delimiter)
    : source.path;
  if (!parentPath) {
    return undefined;
  }

  const candidate = `${parentPath}${delimiter}${targetFolder}`;
  return findFolderByPath(folders, candidate)?.path;
}

function toIsoString(value: string | Date | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === "string" && value) {
    return new Date(value).toISOString();
  }

  return new Date().toISOString();
}
