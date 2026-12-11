import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import plugin from "./index.ts";

interface MockEnv {
  dir: string;
  baseConfigPath: string;
  privAConfigPath: string;
  privBConfigPath: string;
  realGenericPrefsPath: string;
  genericPrefsPath: string;
  corpAPrefsPath: string;
  corpBPrefsPath: string;
  statePath: string;
  workADir: string;
  workBDir: string;
  personalDir: string;
  commands: Map<string, any>;
  tools: Map<string, any>;
  promptsSent: Array<{ sessionID: string; text: string; delivery?: string }>;
  generateCalls: Array<{ model: any; prompt: string }>;
  skillReloads: number;
  emitEvent: (event: any) => void;
  dispose: () => void;
  cleanup: () => Promise<void>;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
}

async function setupMockEnv(options: {
  locationDir: string;
  sessions?: Record<string, { info: any; messages: any[] }>;
  generateResponse?: string | ((call: { model: any; prompt: string }) => string);
  promotionThreshold?: number;
  debounceMs?: number;
  baseModel?: string;
  symlinkGenericSkill?: boolean;
}): Promise<MockEnv> {
  const dir = await mkdtemp(join(tmpdir(), "review-learner-index-test-"));
  const workADir = join(dir, "work-a");
  const workBDir = join(dir, "work-b");
  const personalDir = join(dir, "personal");
  const privADir = join(dir, "private-a");
  const privBDir = join(dir, "private-b");
  const dotfilesSkillsDir = join(dir, "dotfiles-skills");
  const configSkillsDir = join(dir, "config-skills");

  await Promise.all([
    mkdir(workADir, { recursive: true }),
    mkdir(workBDir, { recursive: true }),
    mkdir(personalDir, { recursive: true }),
    mkdir(privADir, { recursive: true }),
    mkdir(privBDir, { recursive: true }),
    mkdir(dotfilesSkillsDir, { recursive: true }),
    mkdir(configSkillsDir, { recursive: true }),
  ]);

  const realGenericPrefsPath = join(dotfilesSkillsDir, "SKILL.md");
  const genericPrefsPath = options.symlinkGenericSkill ? join(configSkillsDir, "SKILL.md") : realGenericPrefsPath;
  const corpAPrefsPath = join(privADir, "preferences.md");
  const corpBPrefsPath = join(privBDir, "preferences.md");
  const statePath = join(dir, "state", "state.json");
  const privAConfigPath = join(privADir, "config.json");
  const privBConfigPath = join(privBDir, "config.json");
  const baseConfigPath = join(dir, "config.json");

  await writeFile(
    realGenericPrefsPath,
    "# Code Review\n\n## Learned Preferences\n\n- Always verify error handling on boundary inputs.\n",
  );
  if (options.symlinkGenericSkill) {
    await symlink(realGenericPrefsPath, genericPrefsPath);
  }

  await writeFile(
    corpAPrefsPath,
    "# Corp A Preferences\n\n## Learned Preferences\n\n- Verify CorpA ABI invariants.\n",
  );
  await writeFile(
    corpBPrefsPath,
    "# Corp B Preferences\n\n## Learned Preferences\n\n- Verify CorpB telemetry schema.\n",
  );

  await writeFile(
    privAConfigPath,
    JSON.stringify({
      id: "corp-a",
      model: "prov-a/sonnet-5-5",
      roots: [workADir],
      remotes: ["corp-a.internal"],
      preferencesPath: corpAPrefsPath,
      sensitivePatterns: ["\\bsecretwidget\\b", "\\bcorp-?a\\b"],
    }),
  );

  await writeFile(
    privBConfigPath,
    JSON.stringify({
      id: "corp-b",
      model: "prov-b/flash-3",
      roots: [workBDir],
      remotes: ["corp-b.internal"],
      preferencesPath: corpBPrefsPath,
      sensitivePatterns: ["\\borion\\b"],
    }),
  );

  await writeFile(
    baseConfigPath,
    JSON.stringify({
      promotionThreshold: options.promotionThreshold ?? 4,
      debounceMs: options.debounceMs ?? 25,
      genericPreferencesPath: genericPrefsPath,
      privateConfigPaths: [privAConfigPath, join(dir, "missing/config.json"), privBConfigPath],
      statePath,
      ...(options.baseModel ? { model: options.baseModel } : {}),
    }),
  );

  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const promptsSent: Array<{ sessionID: string; text: string; delivery?: string }> = [];
  const generateCalls: Array<{ model: any; prompt: string }> = [];
  let skillReloads = 0;

  const eventQueue: any[] = [];
  const waiters: Array<(res: IteratorResult<any>) => void> = [];
  let closed = false;

  const emitEvent = (event: any) => {
    if (closed) return;
    const waiter = waiters.shift();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      eventQueue.push(event);
    }
  };

  const closeEvents = () => {
    closed = true;
    while (waiters.length > 0) {
      waiters.shift()!({ value: undefined, done: true });
    }
  };

  const sessions = options.sessions ?? {};

  const mockCtx: any = {
    location: { directory: options.locationDir },
    options: { configPath: baseConfigPath },
    command: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          add: (def: any) => commands.set(def.name, def),
        });
      },
      reload: async () => {},
    },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          namespace: () => {},
          add: (def: any) => tools.set(def.name, def),
        });
      },
      reload: async () => {},
    },
    skill: {
      reload: async () => {
        skillReloads += 1;
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const entry = sessions[sessionID];
        if (!entry) throw new Error(`Unknown session ${sessionID}`);
        return entry.info;
      },
      context: async ({ sessionID }: { sessionID: string }) => {
        const entry = sessions[sessionID];
        return entry ? entry.messages : [];
      },
      prompt: async (input: any) => {
        promptsSent.push({ sessionID: input.sessionID, text: input.text, delivery: input.delivery });
      },
    },
    experimental: {
      generate: {
        text: async (input: { model: any; prompt: string }) => {
          generateCalls.push(input);
          const text =
            typeof options.generateResponse === "function"
              ? options.generateResponse(input)
              : (options.generateResponse ?? JSON.stringify({ observations: [] }));
          return { text };
        },
      },
    },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => {
        signal?.addEventListener("abort", closeEvents, { once: true });
        return {
          [Symbol.asyncIterator]() {
            return {
              next(): Promise<IteratorResult<any>> {
                if (eventQueue.length > 0) {
                  return Promise.resolve({ value: eventQueue.shift(), done: false });
                }
                if (closed) {
                  return Promise.resolve({ value: undefined, done: true });
                }
                return new Promise((resolve) => waiters.push(resolve));
              },
            };
          },
        };
      },
    },
  };

  const disposeFn = await plugin.setup(mockCtx);

  return {
    dir,
    baseConfigPath,
    privAConfigPath,
    privBConfigPath,
    realGenericPrefsPath,
    genericPrefsPath,
    corpAPrefsPath,
    corpBPrefsPath,
    statePath,
    workADir,
    workBDir,
    personalDir,
    commands,
    tools,
    promptsSent,
    generateCalls,
    get skillReloads() {
      return skillReloads;
    },
    emitEvent,
    dispose: () => {
      disposeFn?.();
      closeEvents();
    },
    cleanup: async () => {
      disposeFn?.();
      closeEvents();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function makePostEditMessages(userQuestion: string) {
  return [
    { id: "m1", type: "user", text: "Fix the bug in src/foo.ts" },
    {
      id: "m2",
      type: "assistant",
      content: [
        { type: "tool", name: "edit", state: { status: "completed", input: { path: "src/foo.ts" } } },
        { type: "text", text: "Done." },
      ],
    },
    { id: "m3", type: "user", text: userQuestion },
    { id: "m4", type: "assistant", content: [{ type: "text", text: "Good point, explained." }] },
  ];
}

test("/review layers generic rules everywhere and isolates private profile rules by workspace", async () => {
  const sessions: Record<string, { info: any; messages: any[] }> = {};
  const env = await setupMockEnv({ locationDir: "/tmp/placeholder", sessions });
  try {
    assert.ok(env.commands.has("review"));
    assert.ok(env.commands.has("review-prefs"));
    assert.deepEqual([...env.tools.keys()].sort(), ["analyze", "approve", "dismiss", "list", "status"]);

    sessions.ses_personal = { info: { id: "ses_personal", location: { directory: env.personalDir } }, messages: [] };
    sessions.ses_work_a = { info: { id: "ses_work_a", location: { directory: env.workADir } }, messages: [] };
    sessions.ses_work_b = { info: { id: "ses_work_b", location: { directory: env.workBDir } }, messages: [] };

    const reviewCmd = env.commands.get("review");

    await reviewCmd.execute({ sessionID: "ses_personal", prompt: { text: "HEAD~1" }, delivery: "steer" });
    await reviewCmd.execute({ sessionID: "ses_work_a", prompt: { text: "" }, delivery: "steer" });
    await reviewCmd.execute({ sessionID: "ses_work_b", prompt: { text: "main" }, delivery: "steer" });

    assert.equal(env.promptsSent.length, 3);

    // Personal workspace: generic only.
    assert.ok(env.promptsSent[0].text.includes("Always verify error handling on boundary inputs."));
    assert.ok(!env.promptsSent[0].text.includes("CorpA ABI"));
    assert.ok(!env.promptsSent[0].text.includes("CorpB telemetry"));

    // Corp A workspace: generic + Corp A only.
    assert.ok(env.promptsSent[1].text.includes("Always verify error handling on boundary inputs."));
    assert.ok(env.promptsSent[1].text.includes("Verify CorpA ABI invariants."));
    assert.ok(!env.promptsSent[1].text.includes("CorpB telemetry"));

    // Corp B workspace: generic + Corp B only.
    assert.ok(env.promptsSent[2].text.includes("Always verify error handling on boundary inputs."));
    assert.ok(env.promptsSent[2].text.includes("Verify CorpB telemetry schema."));
    assert.ok(!env.promptsSent[2].text.includes("CorpA ABI"));
  } finally {
    await env.cleanup();
  }
});

test("passive event observer debounces idle sessions, scopes by location, skips subagents, respects no-default model, and cancels on dispose", async () => {
  const sessions: Record<string, { info: any; messages: any[] }> = {};
  const baseDir = await mkdtemp(join(tmpdir(), "review-learner-loc-"));
  const workDir = join(baseDir, "repo");
  await mkdir(workDir, { recursive: true });

  const env = await setupMockEnv({
    locationDir: workDir,
    debounceMs: 25,
    sessions,
    generateResponse: JSON.stringify({
      observations: [
        {
          rule: "Verify SecretWidget thread safety before modifying shared state.",
          rationale: "User asked about thread safety after patch.",
          suggestedScope: "private",
          matchesCandidateId: null,
        },
      ],
    }),
  });

  try {
    // Point corp-a root to workDir so locationDir matches corp-a.
    const privAConfig = JSON.parse(await readFile(env.privAConfigPath, "utf8"));
    privAConfig.roots = [workDir];
    await writeFile(env.privAConfigPath, JSON.stringify(privAConfig));

    sessions.ses_work = {
      info: { id: "ses_work", location: { directory: workDir } },
      messages: makePostEditMessages("Is SecretWidget thread-safe here?"),
    };
    sessions.ses_child = {
      info: { id: "ses_child", parentID: "ses_work", location: { directory: workDir } },
      messages: makePostEditMessages("Is this child edit safe?"),
    };
    sessions.ses_other_loc = {
      info: { id: "ses_other_loc", location: { directory: env.workBDir } },
      messages: makePostEditMessages("Different location follow-up?"),
    };
    sessions.ses_personal = {
      info: { id: "ses_personal", location: { directory: env.personalDir } },
      messages: makePostEditMessages("Personal follow-up question?"),
    };

    // 1. Different location event -> ignored.
    env.emitEvent({ type: "session.inbox.delivered", location: { directory: env.workBDir }, data: { sessionID: "ses_other_loc" } });
    env.emitEvent({ type: "session.idle", location: { directory: env.workBDir }, data: { sessionID: "ses_other_loc" } });

    // 2. Child/subagent session -> skipped.
    env.emitEvent({ type: "session.inbox.delivered", location: { directory: workDir }, data: { sessionID: "ses_child" } });
    env.emitEvent({ type: "session.idle", location: { directory: workDir }, data: { sessionID: "ses_child" } });

    // 3. Valid work session -> debounced distillation with corp-a's model.
    env.emitEvent({ type: "session.inbox.delivered", location: { directory: workDir }, data: { sessionID: "ses_work" } });
    env.emitEvent({ type: "session.idle", location: { directory: workDir }, data: { sessionID: "ses_work" } });

    await waitFor(() => env.generateCalls.length === 1);
    assert.deepEqual(env.generateCalls[0].model, { providerID: "prov-a", id: "sonnet-5-5" });

    // Wait for state save to settle.
    await waitFor(() => true);
    const listAll = await env.tools.get("list").execute({ includeAll: true });
    assert.ok(listAll.content.includes("cand_1"));
    assert.ok(listAll.content.includes("hits: 1/4"));
    assert.ok(listAll.content.includes("BLOCKED"));

    // Personal workspace has no configured model -> analyze tool reports disabled without calling generate.
    const personalAnalyze = await env.tools.get("analyze").execute({ sessionID: "ses_personal" });
    const parsed = JSON.parse(personalAnalyze.content);
    assert.equal(parsed.analyzed, false);
    assert.match(parsed.reason, /no model configured/i);
    assert.equal(env.generateCalls.length, 1);

    // Disposing cancels any newly scheduled debounce timer cleanly.
    sessions.ses_work_2 = {
      info: { id: "ses_work_2", location: { directory: workDir } },
      messages: makePostEditMessages("Another follow-up?"),
    };
    env.emitEvent({ type: "session.inbox.delivered", location: { directory: workDir }, data: { sessionID: "ses_work_2" } });
    env.emitEvent({ type: "session.idle", location: { directory: workDir }, data: { sessionID: "ses_work_2" } });
    env.dispose();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(env.generateCalls.length, 1);
  } finally {
    await env.cleanup();
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("/review-prefs, symlink preservation, fail-closed safety gates, and watermark protection", async () => {
  const sessions: Record<string, { info: any; messages: any[] }> = {};
  let nextResponse = JSON.stringify({
    observations: [
      {
        rule: "Verify SecretWidget lifecycle invariants on every refactor.",
        rationale: "Asked repeatedly after refactors.",
        suggestedScope: "generic",
        matchesCandidateId: null,
      },
      {
        rule: "Explain tradeoffs before listing modified files.",
        rationale: "User asked why approach A beat B.",
        suggestedScope: "generic",
        matchesCandidateId: null,
      },
    ],
  });

  const env = await setupMockEnv({
    locationDir: "/tmp/placeholder",
    promotionThreshold: 4,
    symlinkGenericSkill: true,
    sessions,
    generateResponse: () => nextResponse,
  });

  try {
    // 1. Unparseable model output does NOT advance watermark.
    sessions.ses_bad = {
      info: { id: "ses_bad", location: { directory: env.workADir } },
      messages: makePostEditMessages("Check error handling"),
    };
    const savedGood = nextResponse;
    nextResponse = "not json at all";
    const badRes = JSON.parse((await env.tools.get("analyze").execute({ sessionID: "ses_bad" })).content);
    assert.equal(badRes.analyzed, false);
    assert.match(badRes.reason, /unparseable/i);

    // Retrying same session with valid JSON succeeds because watermark wasn't advanced.
    nextResponse = savedGood;
    const retryRes = JSON.parse((await env.tools.get("analyze").execute({ sessionID: "ses_bad" })).content);
    assert.equal(retryRes.analyzed, true);

    // 2. Analyze 3 more distinct work sessions so both candidates reach threshold 4.
    for (let i = 2; i <= 4; i++) {
      const sid = `ses_${i}`;
      sessions[sid] = {
        info: { id: sid, location: { directory: env.workADir } },
        messages: makePostEditMessages(`Review follow-up #${i}`),
      };
      const res = await env.tools.get("analyze").execute({ sessionID: sid });
      assert.equal(JSON.parse(res.content).analyzed, true);
    }

    // 3. Exercise /review-prefs status, analyze, and default list commands.
    const prefsCmd = env.commands.get("review-prefs");
    await prefsCmd.execute({ sessionID: "ses_2", prompt: { text: "status" }, delivery: "steer" });
    assert.ok(env.promptsSent[env.promptsSent.length - 1].text.includes("Review Learner Status"));

    await prefsCmd.execute({ sessionID: "ses_2", prompt: { text: "analyze" }, delivery: "steer" });
    assert.ok(env.promptsSent[env.promptsSent.length - 1].text.includes("No new post-edit"));

    await prefsCmd.execute({ sessionID: "ses_2", prompt: { text: "" }, delivery: "steer" });
    const listPrompt = env.promptsSent[env.promptsSent.length - 1].text;
    assert.ok(listPrompt.includes("cand_1"));
    assert.ok(listPrompt.includes("cand_2"));
    assert.ok(listPrompt.includes("2 ready for review"));

    // 4. Approving cand_1 (contains "SecretWidget") to "generic" MUST BE BLOCKED.
    const blocked = await env.tools.get("approve").execute({ candidateId: "cand_1", target: "generic" });
    assert.match(blocked.content, /^BLOCKED:/);
    assert.ok(!(await readFile(env.realGenericPrefsPath, "utf8")).includes("SecretWidget"));

    // 5. Approving cand_2 with an editedRule introducing a term from corp-b ("Orion") MUST BE BLOCKED.
    const blockedEdit = await env.tools.get("approve").execute({
      candidateId: "cand_2",
      target: "generic",
      editedRule: "Always check Orion pipeline schemas before merging.",
    });
    assert.match(blockedEdit.content, /^BLOCKED:/);
    assert.match(blockedEdit.content, /corp-b:/);

    // 6. Fail-closed when a private config is malformed: approving even clean cand_2 to generic MUST BE BLOCKED.
    const origPrivB = await readFile(env.privBConfigPath, "utf8");
    await writeFile(env.privBConfigPath, "{ invalid json");
    const blockedOnError = await env.tools.get("approve").execute({ candidateId: "cand_2", target: "generic" });
    assert.match(blockedOnError.content, /^BLOCKED:/);
    assert.match(blockedOnError.content, /failed to load/i);
    await writeFile(env.privBConfigPath, origPrivB);

    // 7. Approving cand_1 to "corp-a" succeeds; re-approving it is rejected.
    const approvedPrivate = await env.tools.get("approve").execute({ candidateId: "cand_1", target: "corp-a" });
    assert.match(approvedPrivate.content, /Approved cand_1 → corp-a/);
    assert.ok((await readFile(env.corpAPrefsPath, "utf8")).includes("SecretWidget lifecycle invariants"));

    const reapprove = await env.tools.get("approve").execute({ candidateId: "cand_1", target: "corp-b" });
    assert.match(reapprove.content, /already approved/i);

    // 8. Approving clean cand_2 to "generic" preserves symlink and writes into real Dotfiles SKILL.md!
    const approvedGeneric = await env.tools.get("approve").execute({
      candidateId: "cand_2",
      target: "generic",
      editedRule: "Explain design tradeoffs before walking through changed files.",
    });
    assert.match(approvedGeneric.content, /Approved cand_2 → generic/);
    assert.equal((await lstat(env.genericPrefsPath)).isSymbolicLink(), true);
    assert.ok(
      (await readFile(env.realGenericPrefsPath, "utf8")).includes(
        "- Explain design tradeoffs before walking through changed files.",
      ),
    );
    assert.equal(env.skillReloads, 2);

    // 9. Fail-closed when a candidate's originProfileId is not currently loaded, plus dismiss flow.
    const state = JSON.parse(await readFile(env.statePath, "utf8"));
    state.candidates.push({
      id: "cand_99",
      rule: "Check null safety on config lookups.",
      rationale: "Origin profile is unloaded.",
      suggestedScope: "generic",
      originProfileId: "unloaded-corp",
      occurrences: 4,
      sessionIDs: ["ses_1", "ses_2", "ses_3", "ses_4"],
      firstSeenAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      status: "pending",
    });
    await writeFile(env.statePath, JSON.stringify(state));

    const blockedOrigin = await env.tools.get("approve").execute({ candidateId: "cand_99", target: "generic" });
    assert.match(blockedOrigin.content, /^BLOCKED:/);
    assert.match(blockedOrigin.content, /unloaded-corp/);

    const dismissed = await env.tools.get("dismiss").execute({ candidateId: "cand_99", reason: "Not needed" });
    assert.match(dismissed.content, /Dismissed cand_99/);
    assert.ok(!(await env.tools.get("list").execute({ includeAll: true })).content.includes("cand_99"));
  } finally {
    await env.cleanup();
  }
});
