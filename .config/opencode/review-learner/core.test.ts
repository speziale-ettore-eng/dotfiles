import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  appendRuleToMarkdown,
  buildEnhancedReviewPrompt,
  checkSensitive,
  emptyState,
  extractLearnedSection,
  extractReviewDelta,
  isPathInside,
  loadConfigs,
  loadState,
  matchProfile,
  mergeObservations,
  parseDistillationResponse,
  parseModelRef,
  resolveModel,
  STOCK_REVIEW_PROMPT,
} from "./core.ts";

test("parseModelRef parses provider/model, nested ids, variants, and rejects malformed specs", () => {
  assert.equal(parseModelRef(undefined), undefined);
  assert.equal(parseModelRef(""), undefined);
  assert.equal(parseModelRef("no-slash"), undefined);
  assert.equal(parseModelRef("acme/foo#"), undefined);
  assert.equal(parseModelRef("acme/ #high"), undefined);

  assert.deepEqual(parseModelRef("acme/sonnet-5"), {
    providerID: "acme",
    id: "sonnet-5",
  });
  assert.deepEqual(parseModelRef("acme/google/gemini-3.8-flash"), {
    providerID: "acme",
    id: "google/gemini-3.8-flash",
  });
  assert.deepEqual(parseModelRef("acme/sonnet-5#high"), {
    providerID: "acme",
    id: "sonnet-5",
    variant: "high",
  });
});

test("isPathInside handles filesystem root and trailing slashes", () => {
  assert.equal(isPathInside("/foo/bar", "/"), true);
  assert.equal(isPathInside("/foo/bar", "/foo/"), true);
  assert.equal(isPathInside("/foobar", "/foo"), false);
});

test("loadConfigs loads multiple privateConfigPaths, records malformed errors, reserves 'generic', and enforces leak checks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-learner-test-"));
  try {
    const fakeHome = join(dir, "home");
    const priv1 = join(dir, "corp-a", "config.json");
    const priv2 = join(dir, "corp-b", "config.json");
    const privGeneric = join(dir, "generic", "config.json");
    const privBad = join(dir, "broken", "config.json");
    const missing = join(dir, "does-not-exist", "config.json");

    await Promise.all([
      mkdir(join(dir, "corp-a"), { recursive: true }),
      mkdir(join(dir, "corp-b"), { recursive: true }),
      mkdir(join(dir, "generic"), { recursive: true }),
      mkdir(join(dir, "broken"), { recursive: true }),
    ]);

    await writeFile(
      join(dir, "base.json"),
      JSON.stringify({
        promotionThreshold: 4,
        debounceMs: 5000,
        genericPreferencesPath: "~/skills/code-review/SKILL.md",
        privateConfigPaths: [priv1, missing, priv2, privGeneric, privBad],
      }),
    );

    await writeFile(
      priv1,
      JSON.stringify({
        id: "corp-a",
        model: "prov-a/model-1",
        roots: ["~/Work", "~/Work/special"],
        remotes: ["corp-a.internal", "ca"],
        preferencesPath: join(dir, "corp-a", "prefs.md"),
        sensitivePatterns: ["\\bsecretproj\\b", "[invalid-regex("],
      }),
    );

    await writeFile(
      priv2,
      JSON.stringify({
        id: "corp-b",
        model: "prov-b/model-2",
        roots: ["~/Work/special/sub"],
        remotes: ["corp-b.internal"],
        preferencesPath: join(dir, "corp-b", "prefs.md"),
        sensitivePatterns: ["\\bclassified\\b"],
      }),
    );

    await writeFile(
      privGeneric,
      JSON.stringify({
        id: "generic",
        roots: ["~/OtherPrivate"],
      }),
    );

    await writeFile(privBad, "{ broken json");

    const cfg = await loadConfigs(join(dir, "base.json"), fakeHome);
    assert.equal(cfg.base.promotionThreshold, 4);
    assert.equal(cfg.base.model, undefined);
    assert.equal(cfg.profiles.length, 3);
    assert.deepEqual(
      cfg.profiles.map((p) => p.id),
      ["corp-a", "corp-b", "generic-2"],
    );
    assert.equal(cfg.profileErrors.length, 1);
    assert.equal(cfg.profileErrors[0].path, privBad);

    // Most specific root wins.
    const matchedSub = matchProfile(join(fakeHome, "Work/special/sub/repo"), null, cfg.profiles, fakeHome);
    assert.equal(matchedSub?.id, "corp-b");

    const matchedParent = matchProfile(join(fakeHome, "Work/other-repo"), null, cfg.profiles, fakeHome);
    assert.equal(matchedParent?.id, "corp-a");

    // Remote fallback matches when path is outside roots.
    const matchedRemote = matchProfile("/tmp/random", "origin https://git.corp-a.internal/org/repo.git", cfg.profiles, fakeHome);
    assert.equal(matchedRemote?.id, "corp-a");

    // Unmatched workspace returns null and model resolves to undefined (no default).
    const matchedPersonal = matchProfile(join(fakeHome, "Personal/app"), "origin https://github.com/user/app.git", cfg.profiles, fakeHome);
    assert.equal(matchedPersonal, null);
    assert.equal(resolveModel(cfg.base, matchedPersonal), undefined);

    // Profile model resolves when matched.
    assert.deepEqual(resolveModel(cfg.base, matchedParent), {
      providerID: "prov-a",
      id: "model-1",
    });

    // Sanitizer checks union of all loaded private profiles, case-insensitive roots, remotes, and invalid-regex fallback.
    assert.equal(checkSensitive("Always check SecretProj invariants", cfg.profiles, fakeHome).safe, false);
    assert.equal(checkSensitive("Check classified module flags", cfg.profiles, fakeHome).safe, false);
    assert.equal(checkSensitive("Verify paths under ~/work/foo before merging", cfg.profiles, `${fakeHome}/`).safe, false);
    assert.equal(checkSensitive("Check corp-a.internal mirror", cfg.profiles, fakeHome).safe, false);
    assert.equal(checkSensitive("Literal [invalid-regex( token", cfg.profiles, fakeHome).safe, false);
    assert.equal(checkSensitive("Always explain edge cases for empty input slices.", cfg.profiles, fakeHome).safe, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadState backs up corrupt JSON instead of silently clobbering it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-learner-state-"));
  try {
    const statePath = join(dir, "state.json");
    await writeFile(statePath, "{ not valid json");
    const state = await loadState(statePath);
    assert.deepEqual(state, emptyState());
    const files = await readdir(dir);
    assert.ok(files.some((f) => f.startsWith("state.json.corrupt.")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("extractReviewDelta skips /review & meta replies, supports snapshot.files, and preserves tail on long sessions", () => {
  const longFiller = "A".repeat(4_000);
  const messages = [
    { id: "m1", type: "user", text: "Implement parser fix" },
    {
      id: "m2",
      type: "assistant",
      snapshot: { files: ["src/parser.ts"] },
      content: [{ type: "text", text: longFiller }],
    },
    { id: "m3", type: "user", text: `${STOCK_REVIEW_PROMPT}\nExtra` },
    { id: "m4", type: "assistant", content: [{ type: "text", text: "Review output with secret CorpA rule" }] },
    { id: "m5", type: "user", text: "/review-prefs status" },
    { id: "m6", type: "assistant", content: [{ type: "text", text: "Status output" }] },
    { id: "m7", type: "user", text: "Did you check empty input handling?" },
    { id: "m8", type: "assistant", content: [{ type: "text", text: "Good catch, let me verify." }] },
  ];

  // Small cap forces earlier filler to be dropped while preserving the actual follow-up tail.
  const delta = extractReviewDelta(messages, undefined, 500);
  assert.ok(delta);
  assert.deepEqual(delta.editedFiles, ["src/parser.ts"]);
  assert.equal(delta.followUpCount, 1);
  assert.equal(delta.lastMessageID, "m8");
  assert.ok(delta.transcript.includes("Did you check empty input handling?"));
  assert.ok(!delta.transcript.includes("Review output with secret CorpA rule"));
  assert.ok(!delta.transcript.includes("Status output"));

  // Watermark prevents re-analyzing the same follow-up.
  assert.equal(extractReviewDelta(messages, "m8"), null);
});

test("parseDistillationResponse distinguishes invalid output from valid empty observations", () => {
  assert.deepEqual(parseDistillationResponse(""), { ok: false, observations: [] });
  assert.deepEqual(parseDistillationResponse("Sorry, I cannot comply."), { ok: false, observations: [] });
  assert.deepEqual(parseDistillationResponse('{"observations": []}'), { ok: true, observations: [] });

  const fenced = parseDistillationResponse(
    '```json\n{"observations":[{"rule":"Always explain tradeoffs.","rationale":"User asked.","suggestedScope":"generic","matchesCandidateId":null}]}\n```',
  );
  assert.equal(fenced.ok, true);
  assert.equal(fenced.observations.length, 1);
});

test("mergeObservations enforces 1 hit per session, reaches threshold at 4 sessions, supports Unicode, and respects dismissals", () => {
  const state = emptyState();
  const parsed = parseDistillationResponse(
    '{"observations":[{"rule":"Always explain tradeoffs when changing public APIs.","rationale":"User asked why approach A beat B.","suggestedScope":"generic","matchesCandidateId":null}]}',
  );
  assert.equal(parsed.ok, true);

  // Same session twice -> still 1 occurrence.
  mergeObservations(state, parsed.observations, { sessionID: "ses_1", originProfileId: "corp-a" });
  mergeObservations(state, parsed.observations, { sessionID: "ses_1", originProfileId: "corp-a" });
  assert.equal(state.candidates.length, 1);
  assert.equal(state.candidates[0].occurrences, 1);
  assert.equal(state.candidates[0].originProfileId, "corp-a");

  // 3 more distinct sessions -> reaches threshold 4.
  for (const sid of ["ses_2", "ses_3", "ses_4"]) {
    mergeObservations(
      state,
      [{ ...parsed.observations[0], matchesCandidateId: state.candidates[0].id }],
      { sessionID: sid, originProfileId: null },
    );
  }
  assert.equal(state.candidates[0].occurrences, 4);
  assert.equal(state.candidates[0].originProfileId, "corp-a");

  // Dismissed candidate is not re-added or incremented.
  state.candidates[0].status = "dismissed";
  const res = mergeObservations(state, parsed.observations, { sessionID: "ses_5", originProfileId: null });
  assert.equal(res.added.length, 0);
  assert.equal(res.incremented.length, 0);

  // Non-ASCII rules are preserved rather than silently dropped.
  const unicodeRes = mergeObservations(
    state,
    [{ rule: "Vérifier les cas limites sur les entrées vides.", rationale: "Test.", suggestedScope: "generic" }],
    { sessionID: "ses_6", originProfileId: null },
  );
  assert.equal(unicodeRes.added.length, 1);
});

test("appendRuleToMarkdown preserves symlinks, respects exact headings, and strips frontmatter in extractLearnedSection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-learner-md-"));
  try {
    const realSkill = join(dir, "dotfiles-SKILL.md");
    const linkSkill = join(dir, "symlink-SKILL.md");
    const multiSection = join(dir, "multi.md");
    const profilePath = join(dir, "prefs.md");

    await writeFile(
      realSkill,
      "---\nname: Code Review\ndescription: Test\n---\n\n# Code Review\n\n## Learned Preferences (Legacy)\n\n- Old\n\n## Learned Preferences\n\n<!-- placeholder -->\n",
    );
    await symlink(realSkill, linkSkill);

    // Writing through symlink preserves the symlink and updates the real Dotfiles file.
    const r1 = await appendRuleToMarkdown(linkSkill, "Check boundary conditions on empty collections.");
    assert.equal(r1.written, true);
    assert.equal((await lstat(linkSkill)).isSymbolicLink(), true);
    const realContent = await readFile(realSkill, "utf8");
    assert.ok(realContent.includes("- Check boundary conditions on empty collections."));

    // Duplicate rule is rejected.
    const r2 = await appendRuleToMarkdown(linkSkill, "Check boundary conditions on empty collections");
    assert.equal(r2.written, false);

    // Multi-section file appends before the next H2 section.
    await writeFile(multiSection, "# Prefs\n\n## Learned Preferences\n\n- First\n\n## Notes\n\nKeep me.\n");
    await appendRuleToMarkdown(multiSection, "Second");
    const multiContent = await readFile(multiSection, "utf8");
    assert.ok(multiContent.indexOf("- Second") < multiContent.indexOf("## Notes"));

    // Fallback without Learned Preferences strips frontmatter.
    assert.equal(extractLearnedSection("---\nname: X\n---\n\n- Plain rule\n"), "- Plain rule");

    // Creating a missing file works cleanly.
    const created = await appendRuleToMarkdown(profilePath, "Verify internal ABI compatibility.");
    assert.equal(created.written, true);

    const profileMd = await readFile(profilePath, "utf8");
    const workPrompt = buildEnhancedReviewPrompt("feature/$&/test", realContent, profileMd, "corp-a");
    assert.ok(workPrompt.includes("Input: feature/$&/test"));
    assert.ok(workPrompt.includes("Check boundary conditions on empty collections."));
    assert.ok(workPrompt.includes("Verify internal ABI compatibility."));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
