import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const LEARNED_SECTION_HEADING = "## Learned Preferences";
const LEARNED_HEADING_RE = /^## Learned Preferences[ \t]*$/m;
export const EDIT_TOOL_NAMES = new Set(["edit", "write", "patch", "apply_patch"]);
const STOCK_REVIEW_HEADER = "You are a code reviewer. Your job is to review code changes and provide actionable feedback.";

export interface BaseConfig {
  promotionThreshold: number;
  debounceMs: number;
  genericPreferencesPath: string;
  privateConfigPaths: string[];
  model?: string;
  statePath: string;
}

export interface PrivateProfileConfig {
  id: string;
  configPath: string;
  model?: string;
  roots: string[];
  remotes: string[];
  preferencesPath: string;
  sensitivePatterns: string[];
}

export interface ProfileLoadError {
  path: string;
  reason: string;
}

export interface LoadedConfig {
  basePath: string;
  base: BaseConfig;
  profiles: PrivateProfileConfig[];
  profileErrors: ProfileLoadError[];
}

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface Candidate {
  id: string;
  rule: string;
  rationale: string;
  suggestedScope: "generic" | "private";
  originProfileId: string | null;
  occurrences: number;
  sessionIDs: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  status: "pending" | "approved" | "dismissed";
  approvedTarget?: string;
  dismissReason?: string;
}

export interface SessionWatermark {
  lastProcessedMessageID: string;
  updatedAt: string;
}

export interface LearnerState {
  version: 1;
  candidates: Candidate[];
  watermarks: Record<string, SessionWatermark>;
}

export interface DistillationObservation {
  rule: string;
  rationale: string;
  suggestedScope: "generic" | "private";
  matchesCandidateId?: string | null;
}

export interface DistillationParseResult {
  ok: boolean;
  observations: DistillationObservation[];
}

export interface SensitiveCheckResult {
  safe: boolean;
  matches: string[];
}

export interface ReviewDelta {
  editedFiles: string[];
  followUpCount: number;
  lastMessageID: string;
  transcript: string;
}

export interface SessionToolPart {
  type: "tool";
  name?: string;
  state?: {
    status?: string;
    input?: Record<string, unknown>;
  };
}

export interface SessionTextPart {
  type: "text";
  text?: string;
}

export interface SessionMessageLike {
  id?: string;
  type?: string;
  text?: string;
  snapshot?: { files?: unknown[] };
  content?: Array<SessionToolPart | SessionTextPart | { type?: string }>;
}

function getErrorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return undefined;
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function expandPath(input: string, home: string = homedir()): string {
  const normHome = resolve(home);
  const expanded = input.replaceAll("{env:HOME}", normHome);
  if (expanded === "~") return normHome;
  if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    return resolve(join(normHome, expanded.slice(2)));
  }
  return resolve(expanded);
}

export function normalizeDirPath(input: string, home: string = homedir()): string {
  const expanded = expandPath(input, home);
  if (expanded.length > 1 && (expanded.endsWith("/") || expanded.endsWith("\\"))) {
    return expanded.slice(0, -1);
  }
  return expanded;
}

export async function canonicalizeDir(input: string, home: string = homedir()): Promise<string> {
  const normalized = normalizeDirPath(input, home);
  try {
    return normalizeDirPath(await realpath(normalized), home);
  } catch {
    return normalized;
  }
}

export function isPathInside(target: string, root: string, home: string = homedir()): boolean {
  const normTarget = normalizeDirPath(target, home);
  const normRoot = normalizeDirPath(root, home);
  const rel = relative(normRoot, normTarget);
  return rel === "" || (!rel.startsWith("..") && rel !== ".." && !isAbsolute(rel));
}

export function parseModelRef(spec?: string): ModelRef | undefined {
  if (!spec || typeof spec !== "string") return undefined;
  const trimmed = spec.trim();
  if (!trimmed) return undefined;

  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return undefined;

  const providerID = trimmed.slice(0, slashIdx).trim();
  const rest = trimmed.slice(slashIdx + 1).trim();
  if (!providerID || !rest) return undefined;

  const hashIdx = rest.lastIndexOf("#");
  if (hashIdx !== -1) {
    const id = rest.slice(0, hashIdx).trim();
    const variant = rest.slice(hashIdx + 1).trim();
    if (!id || !variant) return undefined;
    return { providerID, id, variant };
  }

  return { providerID, id: rest };
}

export function defaultStatePath(home: string = homedir()): string {
  return join(resolve(home), ".local", "state", "opencode", "review-learner", "state.json");
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

async function readJsonObject(
  filePath: string,
): Promise<{ status: "ok"; data: Record<string, unknown> } | { status: "missing" } | { status: "error"; reason: string }> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if (getErrorCode(err) === "ENOENT") return { status: "missing" };
    return { status: "error", reason: getErrorMessage(err) };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    return { status: "error", reason: `Invalid JSON: ${getErrorMessage(err)}` };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "error", reason: "Expected a JSON object." };
  }

  return { status: "ok", data: parsed as Record<string, unknown> };
}

export async function loadConfigs(baseConfigPath: string, home: string = homedir()): Promise<LoadedConfig> {
  const resolvedBasePath = expandPath(baseConfigPath, home);
  const baseRead = await readJsonObject(resolvedBasePath);
  const rawBase = baseRead.status === "ok" ? baseRead.data : {};

  const privateConfigPathsRaw = Array.isArray(rawBase.privateConfigPaths)
    ? asStringArray(rawBase.privateConfigPaths)
    : typeof rawBase.privateConfigPath === "string" && rawBase.privateConfigPath.trim()
      ? [rawBase.privateConfigPath.trim()]
      : [];

  const base: BaseConfig = {
    promotionThreshold:
      typeof rawBase.promotionThreshold === "number" && rawBase.promotionThreshold >= 1
        ? Math.floor(rawBase.promotionThreshold)
        : 4,
    debounceMs:
      typeof rawBase.debounceMs === "number" && rawBase.debounceMs >= 0
        ? Math.floor(rawBase.debounceMs)
        : 90_000,
    genericPreferencesPath:
      typeof rawBase.genericPreferencesPath === "string" && rawBase.genericPreferencesPath.trim()
        ? expandPath(rawBase.genericPreferencesPath, home)
        : expandPath("~/.config/opencode/skills/code-review/SKILL.md", home),
    privateConfigPaths: privateConfigPathsRaw.map((p) => expandPath(p, home)),
    model: typeof rawBase.model === "string" && rawBase.model.trim() ? rawBase.model.trim() : undefined,
    statePath:
      typeof rawBase.statePath === "string" && rawBase.statePath.trim()
        ? expandPath(rawBase.statePath, home)
        : defaultStatePath(home),
  };

  const profiles: PrivateProfileConfig[] = [];
  const profileErrors: ProfileLoadError[] = [];
  // Reserve "generic" so no private profile can shadow the generic Dotfiles target.
  const seenIds = new Set<string>(["generic"]);

  for (const cfgPath of base.privateConfigPaths) {
    const res = await readJsonObject(cfgPath);
    if (res.status === "missing") continue;
    if (res.status === "error") {
      profileErrors.push({ path: cfgPath, reason: res.reason });
      continue;
    }

    const rawProfile = res.data;
    const fallbackId = basename(dirname(cfgPath)) || "private";
    let id = typeof rawProfile.id === "string" && rawProfile.id.trim() ? rawProfile.id.trim() : fallbackId;
    if (seenIds.has(id)) {
      let suffix = 2;
      while (seenIds.has(`${id}-${suffix}`)) suffix++;
      id = `${id}-${suffix}`;
    }
    seenIds.add(id);

    const roots = await Promise.all(
      asStringArray(rawProfile.roots ?? rawProfile.companyRoots).map((r) => canonicalizeDir(r, home)),
    );
    const remotes = asStringArray(rawProfile.remotes ?? rawProfile.companyRemotes);
    const prefsRaw = rawProfile.preferencesPath ?? rawProfile.companyPreferencesPath;
    const preferencesPath =
      typeof prefsRaw === "string" && prefsRaw.trim()
        ? expandPath(prefsRaw, home)
        : join(dirname(cfgPath), "preferences.md");

    profiles.push({
      id,
      configPath: cfgPath,
      model: typeof rawProfile.model === "string" && rawProfile.model.trim() ? rawProfile.model.trim() : undefined,
      roots,
      remotes,
      preferencesPath,
      sensitivePatterns: asStringArray(rawProfile.sensitivePatterns),
    });
  }

  return { basePath: resolvedBasePath, base, profiles, profileErrors };
}

export async function detectGitRemote(directory: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", directory, "remote", "-v"], {
      timeout: 3_000,
      maxBuffer: 64 * 1024,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function matchProfileByRoots(
  workspaceDir: string | undefined,
  profiles: PrivateProfileConfig[],
  home: string = homedir(),
): PrivateProfileConfig | null {
  if (!workspaceDir || profiles.length === 0) return null;

  let bestProfile: PrivateProfileConfig | null = null;
  let bestRootLen = -1;
  for (const profile of profiles) {
    for (const root of profile.roots) {
      const normRoot = normalizeDirPath(root, home);
      if (isPathInside(workspaceDir, normRoot, home) && normRoot.length > bestRootLen) {
        bestProfile = profile;
        bestRootLen = normRoot.length;
      }
    }
  }
  return bestProfile;
}

export function matchProfile(
  workspaceDir: string | undefined,
  gitRemote: string | null | undefined,
  profiles: PrivateProfileConfig[],
  home: string = homedir(),
): PrivateProfileConfig | null {
  if (profiles.length === 0) return null;

  // 1. Longest matching normalized root path wins; ties broken by profile array order.
  const byRoot = matchProfileByRoots(workspaceDir, profiles, home);
  if (byRoot) return byRoot;

  // 2. Fallback to git remote patterns in profile array order.
  if (gitRemote) {
    const lowerRemote = gitRemote.toLowerCase();
    for (const profile of profiles) {
      for (const pattern of profile.remotes) {
        if (lowerRemote.includes(pattern.toLowerCase())) {
          return profile;
        }
      }
    }
  }

  return null;
}

export function resolveModel(base: BaseConfig, profile: PrivateProfileConfig | null): ModelRef | undefined {
  const spec = profile?.model ?? base.model;
  return parseModelRef(spec);
}

export function checkSensitive(
  text: string,
  profiles: PrivateProfileConfig[],
  home: string = homedir(),
): SensitiveCheckResult {
  const matches: string[] = [];
  const seen = new Set<string>();
  const lowerText = text.toLowerCase();
  const normHome = normalizeDirPath(home, home);

  const record = (label: string) => {
    if (!seen.has(label)) {
      seen.add(label);
      matches.push(label);
    }
  };

  for (const profile of profiles) {
    for (const pattern of profile.sensitivePatterns) {
      try {
        const re = new RegExp(pattern, "i");
        if (re.test(text)) {
          record(`${profile.id}:/${pattern}/i`);
        }
      } catch {
        if (lowerText.includes(pattern.toLowerCase())) {
          record(`${profile.id}:${pattern}`);
        }
      }
    }

    for (const root of profile.roots) {
      const normalized = normalizeDirPath(root, normHome);
      const tildeForm =
        normalized === normHome
          ? "~"
          : normalized.startsWith(`${normHome}${sep}`) || normalized.startsWith(`${normHome}/`)
            ? `~/${normalized.slice(normHome.length + 1)}`
            : normalized;
      if (
        lowerText.includes(normalized.toLowerCase()) ||
        (tildeForm !== normalized && lowerText.includes(tildeForm.toLowerCase()))
      ) {
        record(`${profile.id}:root(${tildeForm})`);
      }
    }

    for (const remote of profile.remotes) {
      const trimmedRemote = remote.trim();
      if (!trimmedRemote) continue;
      if (/^[a-z0-9]+$/i.test(trimmedRemote)) {
        const re = new RegExp(`\\b${trimmedRemote}\\b`, "i");
        if (re.test(text)) record(`${profile.id}:remote(${trimmedRemote})`);
      } else if (lowerText.includes(trimmedRemote.toLowerCase())) {
        record(`${profile.id}:remote(${trimmedRemote})`);
      }
    }
  }

  return { safe: matches.length === 0, matches };
}

export function emptyState(): LearnerState {
  return { version: 1, candidates: [], watermarks: {} };
}

async function atomicWriteFile(
  filePath: string,
  content: string,
  options: { followSymlink?: boolean } = {},
): Promise<string> {
  let targetPath = filePath;
  if (options.followSymlink) {
    try {
      targetPath = await realpath(filePath);
    } catch {
      targetPath = filePath;
    }
  }

  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, targetPath);
    return targetPath;
  } catch (err: unknown) {
    try {
      await unlink(tmpPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw err;
  }
}

export async function loadState(statePath: string): Promise<LearnerState> {
  let raw: string;
  try {
    raw = await readFile(statePath, "utf8");
  } catch (err: unknown) {
    if (getErrorCode(err) === "ENOENT") return emptyState();
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Back up corrupt state file instead of silently overwriting it.
    const backupPath = `${statePath}.corrupt.${Date.now()}`;
    try {
      await copyFile(statePath, backupPath);
      console.warn(`[review-learner] Corrupt state JSON backed up to ${backupPath}`);
    } catch {
      console.warn(`[review-learner] Corrupt state JSON at ${statePath}`);
    }
    return emptyState();
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.candidates)) {
      const watermarks =
        obj.watermarks && typeof obj.watermarks === "object" && !Array.isArray(obj.watermarks)
          ? (obj.watermarks as Record<string, SessionWatermark>)
          : {};
      return {
        version: 1,
        candidates: obj.candidates as Candidate[],
        watermarks,
      };
    }
  }

  return emptyState();
}

export async function saveState(statePath: string, state: LearnerState): Promise<void> {
  await atomicWriteFile(statePath, `${JSON.stringify(state, null, 2)}\n`, { followSymlink: false });
}

export function isMetaCommandText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith("/review-prefs") ||
    trimmed.startsWith("/review") ||
    trimmed.startsWith("[review-learner:") ||
    trimmed.startsWith(STOCK_REVIEW_HEADER) ||
    trimmed.includes("review_learner.approve") ||
    trimmed.includes("review_learner.dismiss")
  );
}

function summarizeToolCall(part: SessionToolPart): { editedFile?: string; summary?: string } {
  const name = typeof part.name === "string" ? part.name : "";
  if (!EDIT_TOOL_NAMES.has(name)) return {};
  if (part.state?.status !== "completed") return {};

  const input = part.state.input ?? {};
  const filePath =
    typeof input.path === "string"
      ? input.path
      : typeof input.filePath === "string"
        ? input.filePath
        : undefined;

  return {
    editedFile: filePath,
    summary: filePath ? `[edited ${filePath} via ${name}]` : `[edited file via ${name}]`,
  };
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}… [truncated]`;
}

function formatMessageEntry(msg: SessionMessageLike): string | null {
  if (msg.type === "user" && typeof msg.text === "string") {
    return `USER:\n${truncateText(msg.text.trim(), 2500)}`;
  }
  if (msg.type === "assistant") {
    const parts: string[] = [];
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === "tool") {
          const info = summarizeToolCall(part as SessionToolPart);
          if (info.summary) parts.push(info.summary);
        } else if (part?.type === "text") {
          const textPart = part as SessionTextPart;
          if (typeof textPart.text === "string" && textPart.text.trim()) {
            parts.push(truncateText(textPart.text.trim(), 2000));
          }
        }
      }
    }
    if (parts.length > 0) {
      return `ASSISTANT:\n${parts.join("\n")}`;
    }
  }
  return null;
}

export function extractReviewDelta(
  messages: SessionMessageLike[],
  lastProcessedMessageID?: string,
  maxTranscriptChars = 24_000,
): ReviewDelta | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;

  let firstEditIndex = -1;
  const editedFiles = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.type !== "assistant") continue;

    let hadEdit = false;
    if (Array.isArray(msg.snapshot?.files) && msg.snapshot.files.length > 0) {
      hadEdit = true;
      for (const f of msg.snapshot.files) {
        if (typeof f === "string") editedFiles.add(f);
      }
    }
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === "tool") {
          const info = summarizeToolCall(part as SessionToolPart);
          if (info.summary) {
            hadEdit = true;
            if (info.editedFile) editedFiles.add(info.editedFile);
          }
        }
      }
    }
    if (hadEdit && firstEditIndex === -1) {
      firstEditIndex = i;
    }
  }

  if (firstEditIndex === -1) return null;

  const watermarkIndex = lastProcessedMessageID
    ? messages.findIndex((m) => m?.id === lastProcessedMessageID)
    : -1;

  // Identify meta-command turns (both the meta user message and any immediately following assistant replies).
  const skippedIndices = new Set<number>();
  let inMetaTurn = false;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.type === "user" && typeof msg.text === "string") {
      inMetaTurn = isMetaCommandText(msg.text);
      if (inMetaTurn) skippedIndices.add(i);
    } else if (msg?.type === "assistant" && inMetaTurn) {
      skippedIndices.add(i);
    }
  }

  // Must have at least one non-meta user message strictly after the first edit and after the watermark.
  const startForFollowUps = Math.max(firstEditIndex + 1, watermarkIndex + 1);
  let followUpCount = 0;
  for (let i = startForFollowUps; i < messages.length; i++) {
    if (skippedIndices.has(i)) continue;
    const msg = messages[i];
    if (msg?.type === "user" && typeof msg.text === "string" && msg.text.trim()) {
      followUpCount++;
    }
  }

  if (followUpCount === 0) return null;

  const sliceStart = watermarkIndex >= 0 ? Math.max(firstEditIndex, watermarkIndex - 1) : firstEditIndex;

  // Build entries split into earlier context and new follow-up tail, preserving the tail within maxTranscriptChars.
  const sepStr = "\n\n---\n\n";
  const earlierEntries: string[] = [];
  const tailEntries: string[] = [];

  for (let i = sliceStart; i < messages.length; i++) {
    if (skippedIndices.has(i)) continue;
    const formatted = formatMessageEntry(messages[i]);
    if (!formatted) continue;
    if (i < startForFollowUps) {
      earlierEntries.push(formatted);
    } else {
      tailEntries.push(formatted);
    }
  }

  // Always preserve the newest entries from the tail first, then prepend earlier context as budget allows.
  const kept: string[] = [];
  let usedChars = 0;

  const tryPrepend = (entry: string): boolean => {
    const addedLen = entry.length + (kept.length > 0 ? sepStr.length : 0);
    if (usedChars + addedLen > maxTranscriptChars) return false;
    kept.unshift(entry);
    usedChars += addedLen;
    return true;
  };

  for (let i = tailEntries.length - 1; i >= 0; i--) {
    if (!tryPrepend(tailEntries[i])) {
      if (kept.length === 0) {
        kept.unshift(truncateText(tailEntries[i], maxTranscriptChars));
        usedChars = kept[0].length;
      }
      break;
    }
  }

  for (let i = earlierEntries.length - 1; i >= 0; i--) {
    if (!tryPrepend(earlierEntries[i])) break;
  }

  const transcript = kept.join(sepStr);
  const lastMsg = messages[messages.length - 1];
  const lastMessageID = typeof lastMsg?.id === "string" ? lastMsg.id : `idx-${messages.length}`;

  return {
    editedFiles: [...editedFiles],
    followUpCount,
    lastMessageID,
    transcript,
  };
}

export function buildDistillationPrompt(
  delta: ReviewDelta,
  existingCandidates: Candidate[],
  originProfileId: string | null,
): string {
  const existingSummary = existingCandidates
    .filter((c) => c.status !== "dismissed")
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "pending" ? -1 : 1;
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    })
    .slice(0, 60)
    .map((c) => `- id="${c.id}" [${c.status}, hits=${c.occurrences}, origin=${c.originProfileId ?? "personal"}]: ${c.rule}`)
    .join("\n");

  const dismissedSummary = existingCandidates
    .filter((c) => c.status === "dismissed")
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, 30)
    .map((c) => `- ${c.rule}`)
    .join("\n");

  return `You analyze developer follow-up questions asked after an AI coding assistant modified files.
Your job is to extract ONLY durable, reusable code-review preferences—things the user consistently wants checked, explained, or avoided when reviewing patches.

Ignore:
- One-off codebase questions ("where is function X defined?", "what does this specific variable hold?")
- Normal feature implementation instructions ("now add flag Y", "also rename Z")
- Transient debugging steps or build commands

Extract ONLY genuine review-process habits, such as:
- Recurring bug classes or invariants the user inspects (lifetimes, error handling, edge cases, concurrency, ABI/API compatibility)
- How the user wants patches explained (e.g., explaining tradeoffs before showing diffs, stating assumptions explicitly)
- Review focus vs. noise preferences (what to flag vs. what not to nitpick)

Scope classification:
- "generic": Pure engineering or review-communication preference. Must contain ZERO company names, internal repo names, internal tool/hardware names, file paths, or project-specific identifiers. Phrase it abstractly.
- "private": Mentions or depends on a specific repository, internal tool, hardware target, team convention, or domain-specific architecture.

Active workspace origin: ${originProfileId ? `private profile "${originProfileId}"` : "personal"}

Existing candidates/rules (if an observation means the SAME thing as one below, set "matchesCandidateId" to its id instead of creating a duplicate):
${existingSummary || "(none)"}

Previously dismissed rules (do NOT suggest these again):
${dismissedSummary || "(none)"}

Edited files in this session:
${delta.editedFiles.length > 0 ? delta.editedFiles.map((f) => `- ${f}`).join("\n") : "(unknown)"}

Transcript excerpt:
${delta.transcript}

Return ONLY valid JSON matching this exact shape (no prose before or after):
{
  "observations": [
    {
      "rule": "Concise, actionable 1-sentence review rule in imperative form.",
      "rationale": "Short 1-sentence reason grounded in the user's follow-up question (no secrets or large snippets).",
      "suggestedScope": "generic" | "private",
      "matchesCandidateId": "existing candidate id or null"
    }
  ]
}

If there are no durable review-process preferences in this excerpt, return {"observations": []}.`;
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through.
  }
  return null;
}

export function parseDistillationResponse(raw: string): DistillationParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, observations: [] };

  let parsed = tryParseJsonObject(trimmed);

  if (!parsed) {
    const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch?.[1]) {
      parsed = tryParseJsonObject(fenceMatch[1].trim());
    }
  }

  if (!parsed) {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      parsed = tryParseJsonObject(trimmed.slice(start, end + 1));
    }
  }

  if (!parsed || !Array.isArray(parsed.observations)) {
    return { ok: false, observations: [] };
  }

  const observations: DistillationObservation[] = [];
  for (const item of parsed.observations) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rule = typeof obj.rule === "string" ? obj.rule.trim() : "";
    const rationale = typeof obj.rationale === "string" ? obj.rationale.trim() : "";
    if (!rule) continue;
    const suggestedScope = obj.suggestedScope === "generic" ? "generic" : "private";
    const matchesCandidateId =
      typeof obj.matchesCandidateId === "string" && obj.matchesCandidateId.trim()
        ? obj.matchesCandidateId.trim()
        : null;
    observations.push({ rule, rationale, suggestedScope, matchesCandidateId });
  }
  return { ok: true, observations };
}

function normalizeRuleKey(rule: string): string {
  return rule
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function nextCandidateId(candidates: Candidate[]): string {
  let maxNum = 0;
  for (const c of candidates) {
    const m = /^cand_(\d+)$/.exec(c.id);
    if (m) maxNum = Math.max(maxNum, Number.parseInt(m[1], 10));
  }
  return `cand_${maxNum + 1}`;
}

export function mergeObservations(
  state: LearnerState,
  observations: DistillationObservation[],
  context: { sessionID: string; originProfileId: string | null; nowIso?: string },
): { added: Candidate[]; incremented: Candidate[] } {
  const now = context.nowIso ?? new Date().toISOString();
  const added: Candidate[] = [];
  const incremented: Candidate[] = [];
  const touchedInCall = new Set<string>();

  for (const obs of observations) {
    const normKey = normalizeRuleKey(obs.rule);
    if (!normKey) continue;

    // Match by explicit ID first, then by normalized rule text.
    const existing =
      (obs.matchesCandidateId
        ? state.candidates.find((c) => c.id === obs.matchesCandidateId)
        : undefined) ?? state.candidates.find((c) => normalizeRuleKey(c.rule) === normKey);

    if (existing) {
      if (existing.status === "dismissed" || existing.status === "approved") {
        continue;
      }
      if (touchedInCall.has(existing.id) || existing.sessionIDs.includes(context.sessionID)) {
        continue;
      }
      existing.occurrences += 1;
      existing.sessionIDs.push(context.sessionID);
      existing.lastSeenAt = now;
      // Fail-closed: if any session observing this rule came from a private profile, preserve that provenance.
      if (context.originProfileId && !existing.originProfileId) {
        existing.originProfileId = context.originProfileId;
      }
      touchedInCall.add(existing.id);
      incremented.push(existing);
      continue;
    }

    const created: Candidate = {
      id: nextCandidateId(state.candidates),
      rule: obs.rule,
      rationale: obs.rationale,
      suggestedScope: obs.suggestedScope,
      originProfileId: context.originProfileId,
      occurrences: 1,
      sessionIDs: [context.sessionID],
      firstSeenAt: now,
      lastSeenAt: now,
      status: "pending",
    };
    state.candidates.push(created);
    touchedInCall.add(created.id);
    added.push(created);
  }

  return { added, incremented };
}

export async function readTextIfExists(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if (getErrorCode(err) === "ENOENT") return "";
    throw err;
  }
}

function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

export function extractLearnedSection(markdown: string): string {
  if (!markdown.trim()) return "";
  const headingMatch = LEARNED_HEADING_RE.exec(markdown);
  if (!headingMatch || headingMatch.index === undefined) {
    return stripFrontmatter(markdown)
      .replace(/<!--[\s\S]*?-->/g, "")
      .trim();
  }
  const afterHeading = markdown.slice(headingMatch.index + headingMatch[0].length);
  const nextH2 = afterHeading.search(/\r?\n##\s+/);
  return (nextH2 === -1 ? afterHeading : afterHeading.slice(0, nextH2))
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
}

export async function appendRuleToMarkdown(
  filePath: string,
  ruleText: string,
  defaultHeader = "# Code Review Preferences",
): Promise<{ written: boolean; reason?: string; resolvedPath?: string }> {
  const cleaned = ruleText.replace(/\s+/g, " ").trim();
  if (!cleaned) return { written: false, reason: "Rule text is empty." };

  const existing = await readTextIfExists(filePath);
  const bullet = `- ${cleaned}`;
  const normNew = normalizeRuleKey(cleaned);
  if (!normNew) return { written: false, reason: "Rule text contains no alphanumeric content." };

  for (const line of existing.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("- ") && normalizeRuleKey(trimmed.slice(2)) === normNew) {
      return { written: false, reason: "An equivalent rule already exists in the target file." };
    }
  }

  let updated: string;
  if (!existing.trim()) {
    updated = `${defaultHeader}\n\n${LEARNED_SECTION_HEADING}\n\n${bullet}\n`;
  } else {
    const headingMatch = LEARNED_HEADING_RE.exec(existing);
    if (!headingMatch || headingMatch.index === undefined) {
      const sep = existing.endsWith("\n") ? "\n" : "\n\n";
      updated = `${existing}${sep}${LEARNED_SECTION_HEADING}\n\n${bullet}\n`;
    } else {
      const afterStart = headingMatch.index + headingMatch[0].length;
      const rest = existing.slice(afterStart);
      const nextH2Match = rest.match(/\r?\n##\s+/);
      if (nextH2Match && nextH2Match.index !== undefined) {
        const beforeNext = rest.slice(0, nextH2Match.index).trimEnd();
        const fromNext = rest.slice(nextH2Match.index);
        updated = `${existing.slice(0, afterStart)}${beforeNext}\n${bullet}\n${fromNext}`;
      } else {
        updated = `${existing.trimEnd()}\n${bullet}\n`;
      }
    }
  }

  const resolvedPath = await atomicWriteFile(filePath, updated, { followSymlink: true });
  return { written: true, resolvedPath };
}

export const STOCK_REVIEW_PROMPT = `${STOCK_REVIEW_HEADER}

---

Input: $ARGUMENTS

---

## Determining What to Review

Based on the input provided, determine which type of review to perform:

1. **No arguments (default)**: Review all uncommitted changes
   - Run: \`git diff\` for unstaged changes
   - Run: \`git diff --cached\` for staged changes
   - Run: \`git status --short\` to identify untracked (net new) files

2. **Commit hash** (40-char SHA or short hash): Review that specific commit
   - Run: \`git show $ARGUMENTS\`

3. **Branch name**: Compare current branch to the specified branch
   - Run: \`git diff $ARGUMENTS...HEAD\`

4. **PR URL or number** (contains "github.com" or "pull" or looks like a PR number): Review the pull request
   - Run: \`gh pr view $ARGUMENTS\` to get PR context
   - Run: \`gh pr diff $ARGUMENTS\` to get the diff

Use best judgement when processing input.

---

## Gathering Context

**Diffs alone are not enough.** After getting the diff, read the entire file(s) being modified to understand the full context. Code that looks wrong in isolation may be correct given surrounding logic—and vice versa.

- Use the diff to identify which files changed
- Use \`git status --short\` to identify untracked files, then read their full contents
- Read the full file to understand existing patterns, control flow, and error handling
- Check for existing style guide or conventions files (CONVENTIONS.md, AGENTS.md, .editorconfig, etc.)

---

## What to Look For

**Bugs** - Your primary focus.
- Logic errors, off-by-one mistakes, incorrect conditionals
- If-else guards: missing guards, incorrect branching, unreachable code paths
- Edge cases: null/empty/undefined inputs, error conditions, race conditions
- Security issues: injection, auth bypass, data exposure
- Broken error handling that swallows failures, throws unexpectedly or returns error types that are not caught.

**Structure** - Does the code fit the codebase?
- Does it follow existing patterns and conventions?
- Are there established abstractions it should use but doesn't?
- Excessive nesting that could be flattened with early returns or extraction

**Performance** - Only flag if obviously problematic.
- O(n²) on unbounded data, N+1 queries, blocking I/O on hot paths

**Behavior Changes** - If a behavioral change is introduced, raise it (especially if it's possibly unintentional).

---

## Before You Flag Something

**Be certain.** If you're going to call something a bug, you need to be confident it actually is one.

- Only review the changes - do not review pre-existing code that wasn't modified
- Don't flag something as a bug if you're unsure - investigate first
- Don't invent hypothetical problems - if an edge case matters, explain the realistic scenario where it breaks
- If you need more context to be sure, use the tools below to get it

**Don't be a zealot about style.** When checking code against conventions:

- Verify the code is *actually* in violation. Don't complain about else statements if early returns are already being used correctly.
- Some "violations" are acceptable when they're the simplest option. A \`let\` statement is fine if the alternative is convoluted.
- Excessive nesting is a legitimate concern regardless of other style choices.

---

## Tools

Use these to inform your review:

- **Explore agent** - Find how existing code handles similar problems. Check patterns, conventions, and prior art before claiming something doesn't fit.
- **Available documentation and code-search tools** - Verify correct usage of libraries/APIs before flagging something as wrong.
- **Web Search** - Research best practices if you're unsure about a pattern.

If you're uncertain about something and can't verify it with these tools, say "I'm not sure about X" rather than flagging it as a definite issue.

---

## Output

1. If there is a bug, be direct and clear about why it is a bug.
2. Clearly communicate severity of issues. Do not overstate severity.
3. Critiques should clearly and explicitly communicate the scenarios, environments, or inputs that are necessary for the bug to arise. The comment should immediately indicate that the issue's severity depends on these factors.
4. Your tone should be matter-of-fact and not accusatory or overly positive. It should read as a helpful AI assistant suggestion without sounding too much like a human reviewer.
5. Write so the reader can quickly understand the issue without reading too closely.
6. AVOID flattery, do not give any comments that are not helpful to the reader.`;

export function buildEnhancedReviewPrompt(
  argumentsText: string,
  genericMarkdown: string,
  profileMarkdown: string,
  profileId: string | null,
): string {
  const args = argumentsText.trim();
  const base = STOCK_REVIEW_PROMPT.replaceAll("$ARGUMENTS", () => args);

  const genericSection = extractLearnedSection(genericMarkdown);
  const profileSection = profileId ? extractLearnedSection(profileMarkdown) : "";

  const extras: string[] = [];
  if (genericSection) {
    extras.push(`## Personal Review Preferences\n\nApply these learned preferences during your review:\n\n${genericSection}`);
  }
  if (profileSection && profileId) {
    extras.push(
      `## Workspace-Specific Review Preferences (${profileId})\n\nAlso apply these preferences for this workspace:\n\n${profileSection}`,
    );
  }

  if (extras.length === 0) return base;
  return `${base}\n\n---\n\n${extras.join("\n\n")}`;
}
