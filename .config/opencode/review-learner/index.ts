import { fileURLToPath } from "node:url";
import {
  appendRuleToMarkdown,
  buildDistillationPrompt,
  buildEnhancedReviewPrompt,
  canonicalizeDir,
  checkSensitive,
  detectGitRemote,
  extractLearnedSection,
  extractReviewDelta,
  getErrorMessage,
  loadConfigs,
  loadState,
  matchProfile,
  matchProfileByRoots,
  mergeObservations,
  parseDistillationResponse,
  readTextIfExists,
  resolveModel,
  saveState,
  type Candidate,
  type LoadedConfig,
  type PrivateProfileConfig,
  type SessionMessageLike,
} from "./core.ts";

const BASE_CONFIG_PATH = fileURLToPath(new URL("./config.json", import.meta.url));
const LOG_PREFIX = "[review-learner]";

// Module-scoped coordination across multiple location instances in the same server process.
const pathLocks = new Map<string, Promise<void>>();
const inFlightSessions = new Set<string>();

async function withPathLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = await canonicalizeDir(filePath);
  const prev = pathLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  pathLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (pathLocks.get(key) === chained) {
      pathLocks.delete(key);
    }
  }
}

interface SessionRecord {
  id?: string;
  parentID?: string;
  location?: { directory?: string };
}

interface CommandInvocation {
  sessionID: string;
  prompt?: { text?: string; [key: string]: unknown };
  delivery?: string;
}

interface ToolContext {
  sessionID?: string;
}

interface ServerEvent {
  type?: string;
  location?: { directory?: string };
  data?: { sessionID?: string };
}

interface GenerateTextFn {
  (input: { model: { providerID: string; id: string; variant?: string }; prompt: string }): Promise<unknown>;
}

interface PluginContext {
  location?: { directory?: string };
  options?: { configPath?: string };
  command?: {
    transform(cb: (editor: { add(def: unknown): void }) => void): Promise<unknown>;
    reload?: () => Promise<unknown>;
  };
  tool?: {
    transform(cb: (editor: { namespace(def: unknown): void; add(def: unknown): void }) => void): Promise<unknown>;
    reload?: () => Promise<unknown>;
  };
  skill?: {
    reload?: () => Promise<unknown>;
  };
  session?: {
    get(input: { sessionID: string }): Promise<unknown>;
    context(input: { sessionID: string }): Promise<unknown>;
    prompt(input: Record<string, unknown>): Promise<unknown>;
  };
  event?: {
    subscribe(options: { types: string[]; signal: AbortSignal }): AsyncIterable<ServerEvent>;
  };
  experimental?: {
    generate?: { text?: GenerateTextFn };
  };
  generate?: { text?: GenerateTextFn };
}

function logWarn(msg: string, detail?: unknown): void {
  if (detail !== undefined) {
    console.warn(`${LOG_PREFIX} ${msg}`, detail);
  } else {
    console.warn(`${LOG_PREFIX} ${msg}`);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function unwrapSession(res: unknown): SessionRecord | null {
  const rec = asRecord(res);
  if (!rec) return null;
  const inner = asRecord(rec.data) ?? rec;
  return inner as SessionRecord;
}

function unwrapMessages(res: unknown): SessionMessageLike[] {
  if (Array.isArray(res)) return res as SessionMessageLike[];
  const rec = asRecord(res);
  if (!rec) return [];
  if (Array.isArray(rec.data)) return rec.data as SessionMessageLike[];
  if (Array.isArray(rec.messages)) return rec.messages as SessionMessageLike[];
  return [];
}

function unwrapGeneratedText(res: unknown): string {
  if (typeof res === "string") return res;
  const rec = asRecord(res);
  if (!rec) return "";
  if (typeof rec.text === "string") return rec.text;
  const data = asRecord(rec.data);
  if (data && typeof data.text === "string") return data.text;
  return "";
}

function formatCandidateList(
  candidates: Candidate[],
  threshold: number,
  cfg: LoadedConfig,
  options: { includeAll?: boolean; includeDismissed?: boolean } = {},
): string {
  const pending = candidates.filter((c) => c.status === "pending");
  const ready = pending.filter((c) => c.occurrences >= threshold);
  const below = pending.filter((c) => c.occurrences < threshold);
  const approved = candidates.filter((c) => c.status === "approved");
  const dismissed = candidates.filter((c) => c.status === "dismissed");

  const visible = options.includeAll ? pending : ready;
  const sorted = [...visible].sort((a, b) => b.occurrences - a.occurrences || b.lastSeenAt.localeCompare(a.lastSeenAt));

  const lines: string[] = [
    `Promotion threshold: ${threshold} occurrences`,
    `Counts: ${ready.length} ready for review, ${below.length} below threshold, ${approved.length} approved, ${dismissed.length} dismissed`,
  ];

  if (cfg.profileErrors.length > 0) {
    lines.push(
      `WARNING: ${cfg.profileErrors.length} private config(s) failed to load (generic promotion is fail-closed until fixed):`,
      ...cfg.profileErrors.map((e) => `  - ${e.path}: ${e.reason}`),
    );
  }

  if (sorted.length === 0) {
    lines.push(
      options.includeAll
        ? "No pending candidates."
        : below.length > 0
          ? `No candidates have reached ${threshold} occurrences yet. Run \`/review-prefs --all\` to inspect the ${below.length} below-threshold candidate(s).`
          : "No pending candidates yet.",
    );
  } else {
    lines.push("");
    for (const c of sorted) {
      const sensitivity = checkSensitive(c.rule, cfg.profiles);
      const originUnloaded = c.originProfileId !== null && !cfg.profiles.some((p) => p.id === c.originProfileId);
      const defaultTarget = c.originProfileId ?? "generic";
      let genericAllowed = "yes";
      if (cfg.profileErrors.length > 0) {
        genericAllowed = "BLOCKED (private config load error)";
      } else if (originUnloaded) {
        genericAllowed = `BLOCKED (origin profile "${c.originProfileId}" not loaded)`;
      } else if (!sensitivity.safe) {
        genericAllowed = `BLOCKED (${sensitivity.matches.join(", ")})`;
      }
      lines.push(
        `- **${c.id}** (hits: ${c.occurrences}/${threshold}, origin: ${c.originProfileId ?? "personal"}, suggested: ${c.suggestedScope}, default target: ${defaultTarget}, generic allowed: ${genericAllowed})`,
      );
      lines.push(`  - Rule: ${c.rule}`);
      if (c.rationale) lines.push(`  - Rationale: ${c.rationale}`);
    }
  }

  if (options.includeDismissed && dismissed.length > 0) {
    lines.push("", "Dismissed candidates:");
    for (const c of dismissed) {
      lines.push(`- ${c.id}: ${c.rule}${c.dismissReason ? ` (${c.dismissReason})` : ""}`);
    }
  }

  return lines.join("\n");
}

export default {
  id: "review-learner",

  async setup(ctx: PluginContext) {
    // Guard against incomplete/v1 plugin contexts.
    if (!ctx?.command || !ctx?.session || !ctx?.event || !ctx?.tool) return;

    const baseConfigPath =
      typeof ctx.options?.configPath === "string" && ctx.options.configPath.trim()
        ? ctx.options.configPath.trim()
        : BASE_CONFIG_PATH;

    const controller = new AbortController();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const dirtySessions = new Set<string>();

    const loadCurrentConfigs = async (): Promise<LoadedConfig> => {
      const cfg = await loadConfigs(baseConfigPath);
      for (const err of cfg.profileErrors) {
        logWarn(`Private profile config failed to load (${err.path}): ${err.reason}`);
      }
      return cfg;
    };

    const getWorkspaceContext = async (
      sessionID?: string,
      prefetchedSession?: SessionRecord | null,
    ): Promise<{ cfg: LoadedConfig; directory: string | undefined; profile: PrivateProfileConfig | null }> => {
      const cfg = await loadCurrentConfigs();
      let rawDir: string | undefined = ctx.location?.directory;

      if (prefetchedSession?.location?.directory) {
        rawDir = prefetchedSession.location.directory;
      } else if (sessionID && prefetchedSession === undefined) {
        try {
          const session = unwrapSession(await ctx.session!.get({ sessionID }));
          if (typeof session?.location?.directory === "string" && session.location.directory) {
            rawDir = session.location.directory;
          }
        } catch {
          // Fall back to ctx.location.directory.
        }
      }

      const directory = rawDir ? await canonicalizeDir(rawDir) : undefined;

      // Fast path: match by roots before spawning `git remote -v`.
      let profile = matchProfileByRoots(directory, cfg.profiles);
      if (!profile && directory && cfg.profiles.some((p) => p.remotes.length > 0)) {
        const gitRemote = await detectGitRemote(directory);
        profile = matchProfile(directory, gitRemote, cfg.profiles);
      }

      return { cfg, directory, profile };
    };

    const scheduleDistill = async (sessionID: string): Promise<void> => {
      if (controller.signal.aborted) return;

      const existing = timers.get(sessionID);
      if (existing) clearTimeout(existing);

      let debounceMs = 90_000;
      try {
        const cfg = await loadCurrentConfigs();
        debounceMs = cfg.base.debounceMs;
      } catch {
        // Use fallback debounce.
      }

      if (controller.signal.aborted) return;

      const timer = setTimeout(() => {
        timers.delete(sessionID);
        if (controller.signal.aborted || !dirtySessions.has(sessionID)) return;
        if (inFlightSessions.has(sessionID)) {
          // Leave dirtySessions set so distillSession's finally block reschedules once finished.
          return;
        }
        dirtySessions.delete(sessionID);
        void distillSession(sessionID).catch((err) => logWarn("Background distill error:", getErrorMessage(err)));
      }, debounceMs);

      timer.unref?.();
      timers.set(sessionID, timer);
    };

    const distillSession = async (
      sessionID: string,
      opts: { force?: boolean } = {},
    ): Promise<{
      analyzed: boolean;
      reason?: string;
      modelUsed?: string;
      profileId?: string | null;
      addedCount?: number;
      incrementedCount?: number;
    }> => {
      if (inFlightSessions.has(sessionID)) {
        return { analyzed: false, reason: "Analysis already in progress for this session." };
      }

      inFlightSessions.add(sessionID);
      try {
        let session: SessionRecord | null;
        try {
          session = unwrapSession(await ctx.session!.get({ sessionID }));
        } catch (err: unknown) {
          return { analyzed: false, reason: `Could not read session: ${getErrorMessage(err)}` };
        }

        // Skip subagent/child sessions.
        if (session?.parentID) {
          return { analyzed: false, reason: "Skipped child/subagent session." };
        }

        const { cfg, profile } = await getWorkspaceContext(sessionID, session);
        const model = resolveModel(cfg.base, profile);
        if (!model) {
          return {
            analyzed: false,
            profileId: profile?.id ?? null,
            reason: "Distillation disabled: no model configured for this workspace.",
          };
        }

        const generateFn = ctx.experimental?.generate?.text ?? ctx.generate?.text;
        if (typeof generateFn !== "function") {
          return { analyzed: false, reason: "Server generate.text API is unavailable." };
        }

        const statePath = cfg.base.statePath;
        const stateSnapshot = await withPathLock(statePath, () => loadState(statePath));
        const watermark = opts.force ? undefined : stateSnapshot.watermarks[sessionID]?.lastProcessedMessageID;

        const messages = unwrapMessages(await ctx.session!.context({ sessionID }));
        const delta = extractReviewDelta(messages, watermark);
        if (!delta) {
          return {
            analyzed: false,
            profileId: profile?.id ?? null,
            reason: "No new post-edit user follow-up questions to analyze.",
          };
        }

        const prompt = buildDistillationPrompt(delta, stateSnapshot.candidates, profile?.id ?? null);
        const genRes = await generateFn({
          model: model.variant
            ? { providerID: model.providerID, id: model.id, variant: model.variant }
            : { providerID: model.providerID, id: model.id },
          prompt,
        });
        const rawText = unwrapGeneratedText(genRes);
        const parsed = parseDistillationResponse(rawText);
        if (!parsed.ok) {
          logWarn(`Unparseable distillation response for ${sessionID}; watermark not advanced.`);
          return {
            analyzed: false,
            modelUsed: `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`,
            profileId: profile?.id ?? null,
            reason: "Distillation model returned unparseable output; watermark was not advanced.",
          };
        }

        const merged = await withPathLock(statePath, async () => {
          const fresh = await loadState(statePath);
          const result = mergeObservations(fresh, parsed.observations, {
            sessionID,
            originProfileId: profile?.id ?? null,
          });
          fresh.watermarks[sessionID] = {
            lastProcessedMessageID: delta.lastMessageID,
            updatedAt: new Date().toISOString(),
          };
          await saveState(statePath, fresh);
          return result;
        });

        return {
          analyzed: true,
          modelUsed: `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`,
          profileId: profile?.id ?? null,
          addedCount: merged.added.length,
          incrementedCount: merged.incremented.length,
        };
      } catch (err: unknown) {
        logWarn(`Distillation failed for ${sessionID}:`, getErrorMessage(err));
        return { analyzed: false, reason: `Distillation error: ${getErrorMessage(err)}` };
      } finally {
        inFlightSessions.delete(sessionID);
        if (!controller.signal.aborted && dirtySessions.has(sessionID) && !timers.has(sessionID)) {
          void scheduleDistill(sessionID);
        }
      }
    };

    const buildStatusReport = async (sessionID?: string): Promise<string> => {
      const { cfg, directory, profile } = await getWorkspaceContext(sessionID);
      const model = resolveModel(cfg.base, profile);
      const state = await withPathLock(cfg.base.statePath, () => loadState(cfg.base.statePath));

      const genericMd = await readTextIfExists(cfg.base.genericPreferencesPath);
      const genericRulesCount = extractLearnedSection(genericMd)
        .split(/\r?\n/)
        .filter((l) => l.trim().startsWith("- ")).length;

      const profileMd = profile ? await readTextIfExists(profile.preferencesPath) : "";
      const profileRulesCount = profile
        ? extractLearnedSection(profileMd)
            .split(/\r?\n/)
            .filter((l) => l.trim().startsWith("- ")).length
        : 0;

      const pending = state.candidates.filter((c) => c.status === "pending");
      const ready = pending.filter((c) => c.occurrences >= cfg.base.promotionThreshold);

      const lines = [
        `Review Learner Status`,
        `- Base config: ${cfg.basePath}`,
        `- Loaded private profiles: ${cfg.profiles.length > 0 ? cfg.profiles.map((p) => `${p.id} (${p.configPath})`).join(", ") : "(none)"}`,
        `- Active workspace: ${directory ?? "(unknown)"} → ${profile ? `private profile "${profile.id}"` : "personal"}`,
        `- Distillation model: ${model ? `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}` : "disabled (no model configured)"}`,
        `- Promotion threshold: ${cfg.base.promotionThreshold} occurrences`,
        `- Debounce delay: ${cfg.base.debounceMs} ms`,
        `- Ephemeral state: ${cfg.base.statePath}`,
        `- Generic preferences: ${cfg.base.genericPreferencesPath} (${genericRulesCount} rule(s))`,
      ];

      if (profile) {
        lines.push(`- Profile "${profile.id}" preferences: ${profile.preferencesPath} (${profileRulesCount} rule(s))`);
      }

      if (cfg.profileErrors.length > 0) {
        lines.push(
          `- Private config errors (generic approval fail-closed): ${cfg.profileErrors.map((e) => `${e.path} (${e.reason})`).join("; ")}`,
        );
      }

      lines.push(
        `- Staged queue: ${ready.length} ready (>= ${cfg.base.promotionThreshold} hits), ${pending.length - ready.length} below threshold`,
      );
      return lines.join("\n");
    };

    // 1. Register gated management tools under namespace `review_learner`.
    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "review_learner",
        description:
          "Inspect, analyze, approve, or dismiss staged code-review preferences learned from post-edit review interactions.",
      });

      editor.add({
        name: "status",
        description: "Show review-learner configuration, active workspace profile, distillation model, and queue counts.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "review_learner", codemode: true },
        execute: async (_input: unknown, toolCtx?: ToolContext) => ({
          content: await buildStatusReport(toolCtx?.sessionID),
        }),
      });

      editor.add({
        name: "list",
        description: "List staged review preference candidates.",
        input: {
          type: "object",
          properties: {
            includeAll: {
              type: "boolean",
              description: "Include pending candidates below the promotion threshold.",
            },
            includeDismissed: {
              type: "boolean",
              description: "Also include previously dismissed candidates.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "review_learner", codemode: true },
        execute: async (input: unknown) => {
          const rec = asRecord(input);
          const cfg = await loadCurrentConfigs();
          const state = await withPathLock(cfg.base.statePath, () => loadState(cfg.base.statePath));
          return {
            content: formatCandidateList(state.candidates, cfg.base.promotionThreshold, cfg, {
              includeAll: rec?.includeAll === true,
              includeDismissed: rec?.includeDismissed === true,
            }),
          };
        },
      });

      editor.add({
        name: "analyze",
        description: "Immediately run distillation on the current (or specified) session.",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "Optional session ID (defaults to current session)." },
            force: { type: "boolean", description: "Ignore watermark and re-analyze from the first edit." },
          },
          additionalProperties: false,
        },
        options: { namespace: "review_learner", codemode: true },
        execute: async (input: unknown, toolCtx?: ToolContext) => {
          const rec = asRecord(input);
          const targetSessionID = (typeof rec?.sessionID === "string" && rec.sessionID.trim()) || toolCtx?.sessionID;
          if (!targetSessionID) return { content: "No active sessionID available." };
          const res = await distillSession(targetSessionID, { force: rec?.force === true });
          return { content: JSON.stringify(res, null, 2) };
        },
      });

      editor.add({
        name: "approve",
        description:
          "Approve a staged candidate and append it to either 'generic' (Dotfiles) or a named private profile's preferences file. Enforces sensitive-pattern checks before writing to 'generic'. Only call after explicit user confirmation.",
        input: {
          type: "object",
          properties: {
            candidateId: { type: "string", description: "Candidate ID (e.g. cand_1)." },
            target: {
              type: "string",
              description: 'Destination: "generic" for personal Dotfiles skill, or a loaded private profile id (e.g. "work").',
            },
            editedRule: {
              type: "string",
              description: "Optional user-edited rule text to write instead of the original candidate rule.",
            },
          },
          required: ["candidateId", "target"],
          additionalProperties: false,
        },
        options: { namespace: "review_learner", codemode: true },
        execute: async (input: unknown) => {
          const rec = asRecord(input);
          const cfg = await loadCurrentConfigs();
          const candidateId = typeof rec?.candidateId === "string" ? rec.candidateId.trim() : "";
          const target = typeof rec?.target === "string" ? rec.target.trim() : "";
          const editedRule =
            typeof rec?.editedRule === "string" && rec.editedRule.trim() ? rec.editedRule.trim() : undefined;

          return await withPathLock(cfg.base.statePath, async () => {
            const state = await loadState(cfg.base.statePath);
            const candidate = state.candidates.find((c) => c.id === candidateId);
            if (!candidate) {
              return { content: `Error: candidate "${candidateId}" not found.` };
            }
            if (candidate.status === "approved") {
              return {
                content: `Error: candidate "${candidateId}" is already approved (target: ${candidate.approvedTarget ?? "unknown"}).`,
              };
            }

            const finalRule = editedRule ?? candidate.rule;
            let destPath: string;
            let defaultHeader: string;

            if (target === "generic") {
              // Fail closed if any private profile config failed to load.
              if (cfg.profileErrors.length > 0) {
                const details = cfg.profileErrors.map((e) => `${e.path} (${e.reason})`).join("; ");
                return {
                  content: `BLOCKED: Refusing to write to generic preferences (${cfg.base.genericPreferencesPath}) because one or more private configs failed to load: ${details}. Fix the private config first so sensitivity checks can run.`,
                };
              }
              // Fail closed if the candidate originated in a private profile that is currently not loaded.
              if (candidate.originProfileId && !cfg.profiles.some((p) => p.id === candidate.originProfileId)) {
                return {
                  content: `BLOCKED: Refusing to write "${finalRule}" to generic preferences because it originated in private profile "${candidate.originProfileId}", which is not currently loaded (its sensitive patterns cannot be verified).`,
                };
              }
              const sensitivity = checkSensitive(finalRule, cfg.profiles);
              if (!sensitivity.safe) {
                return {
                  content: `BLOCKED: Refusing to write "${finalRule}" to generic preferences (${cfg.base.genericPreferencesPath}) because it matched sensitive pattern(s): ${sensitivity.matches.join(", ")}. Rephrase to remove private/company terms or approve to a private profile instead.`,
                };
              }
              destPath = cfg.base.genericPreferencesPath;
              defaultHeader = "# Code Review";
            } else {
              const profile = cfg.profiles.find((p) => p.id === target);
              if (!profile) {
                const available = cfg.profiles.map((p) => p.id).join(", ") || "(none)";
                return {
                  content: `Error: unknown target profile "${target}". Valid targets: "generic"${available !== "(none)" ? `, ${available}` : ""}.`,
                };
              }
              destPath = profile.preferencesPath;
              defaultHeader = `# ${profile.id} Code Review Preferences`;
            }

            const writeRes = await withPathLock(destPath, () =>
              appendRuleToMarkdown(destPath, finalRule, defaultHeader),
            );
            if (!writeRes.written && !writeRes.reason?.includes("already exists")) {
              return { content: `Error: could not write rule for ${candidate.id}: ${writeRes.reason ?? "unknown error"}` };
            }

            candidate.rule = finalRule;
            candidate.status = "approved";
            candidate.approvedTarget = target;
            await saveState(cfg.base.statePath, state);

            try {
              await ctx.skill?.reload?.();
            } catch {
              // Best effort.
            }

            return {
              content: writeRes.written
                ? `Approved ${candidate.id} → ${target} (${writeRes.resolvedPath ?? destPath}):\n- ${finalRule}`
                : `Marked ${candidate.id} approved (${writeRes.reason}). Target: ${destPath}`,
            };
          });
        },
      });

      editor.add({
        name: "dismiss",
        description: "Dismiss a staged candidate so it will not be suggested again.",
        input: {
          type: "object",
          properties: {
            candidateId: { type: "string", description: "Candidate ID (e.g. cand_1)." },
            reason: { type: "string", description: "Optional short reason for dismissal." },
          },
          required: ["candidateId"],
          additionalProperties: false,
        },
        options: { namespace: "review_learner", codemode: true },
        execute: async (input: unknown) => {
          const rec = asRecord(input);
          const cfg = await loadCurrentConfigs();
          const candidateId = typeof rec?.candidateId === "string" ? rec.candidateId.trim() : "";
          const reason = typeof rec?.reason === "string" ? rec.reason.trim() : undefined;

          return await withPathLock(cfg.base.statePath, async () => {
            const state = await loadState(cfg.base.statePath);
            const candidate = state.candidates.find((c) => c.id === candidateId);
            if (!candidate) {
              return { content: `Error: candidate "${candidateId}" not found.` };
            }
            candidate.status = "dismissed";
            if (reason) candidate.dismissReason = reason;
            await saveState(cfg.base.statePath, state);
            return { content: `Dismissed ${candidate.id}: ${candidate.rule}` };
          });
        },
      });
    });

    // 2. Enhance built-in `/review` and register `/review-prefs`.
    await ctx.command.transform((editor) => {
      editor.add({
        name: "review",
        description: "review changes [commit|branch|pr], defaults to uncommitted",
        execute: async ({ sessionID, prompt, delivery }: CommandInvocation) => {
          const { cfg, profile } = await getWorkspaceContext(sessionID);
          const genericMd = await readTextIfExists(cfg.base.genericPreferencesPath);
          const profileMd = profile ? await readTextIfExists(profile.preferencesPath) : "";
          const text = buildEnhancedReviewPrompt(
            typeof prompt?.text === "string" ? prompt.text : "",
            genericMd,
            profileMd,
            profile?.id ?? null,
          );

          await ctx.session!.prompt({
            ...prompt,
            sessionID,
            text,
            delivery,
          });
        },
      });

      editor.add({
        name: "review-prefs",
        description: "manage learned code-review preferences [status|analyze|--all]",
        execute: async ({ sessionID, prompt, delivery }: CommandInvocation) => {
          const args = typeof prompt?.text === "string" ? prompt.text.trim() : "";
          const tokens = args ? args.split(/\s+/) : [];
          const sub = tokens[0]?.toLowerCase() ?? "";

          if (sub === "status") {
            const report = await buildStatusReport(sessionID);
            await ctx.session!.prompt({
              ...prompt,
              sessionID,
              text: `[review-learner:status]\nPresent the following review-learner status clearly to the user without modifying any files:\n\n${report}`,
              delivery,
            });
            return;
          }

          if (sub === "analyze") {
            const force = tokens.includes("--force");
            const res = await distillSession(sessionID, { force });
            await ctx.session!.prompt({
              ...prompt,
              sessionID,
              text: `[review-learner:analyze]\nSummarize this session analysis result concisely for the user:\n\n${JSON.stringify(res, null, 2)}`,
              delivery,
            });
            return;
          }

          const includeAll = tokens.includes("--all") || tokens.includes("-a");
          const includeDismissed = tokens.includes("--dismissed");
          const cfg = await loadCurrentConfigs();
          const state = await withPathLock(cfg.base.statePath, () => loadState(cfg.base.statePath));
          const summary = formatCandidateList(state.candidates, cfg.base.promotionThreshold, cfg, {
            includeAll,
            includeDismissed,
          });
          const validTargets = ["generic", ...cfg.profiles.map((p) => p.id)].join(", ");

          await ctx.session!.prompt({
            ...prompt,
            sessionID,
            text: `[review-learner:list]\nPresent the staged code-review preference candidates below to the user.\nValid approval targets: ${validTargets}.\nDo NOT approve or dismiss anything until the user confirms. When they confirm, call \`tools.review_learner.approve\` (for approvals, with optional \`editedRule\`) or \`tools.review_learner.dismiss\` via execute.\n\n${summary}`,
            delivery,
          });
        },
      });
    });

    // 3. Passive session observer (location-scoped to prevent duplicate processing across locations).
    const myDir = ctx.location?.directory ? await canonicalizeDir(ctx.location.directory) : undefined;

    void (async () => {
      try {
        const stream = ctx.event!.subscribe({
          types: ["session.inbox.delivered", "session.idle"],
          signal: controller.signal,
        });
        for await (const event of stream) {
          const eventDir = event?.location?.directory ? await canonicalizeDir(event.location.directory) : undefined;
          if (myDir && eventDir && eventDir !== myDir) continue;

          const sessionID = event?.data?.sessionID;
          if (typeof sessionID !== "string" || !sessionID) continue;

          if (event.type === "session.inbox.delivered") {
            dirtySessions.add(sessionID);
            const existing = timers.get(sessionID);
            if (existing) {
              clearTimeout(existing);
              timers.delete(sessionID);
            }
          } else if (event.type === "session.idle") {
            if (dirtySessions.has(sessionID)) {
              await scheduleDistill(sessionID);
            }
          }
        }
      } catch (err: unknown) {
        if (!controller.signal.aborted) {
          logWarn("Event stream stopped:", getErrorMessage(err));
        }
      }
    })();

    return () => {
      controller.abort();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      dirtySessions.clear();
    };
  },
};
