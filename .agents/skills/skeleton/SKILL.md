---
name: skeleton
description: Use Skeleton to find canonical repository context for questions or source changes, to review a draft pull request and record the findings on it, or to perform setup, configuration, auditing, document dependencies, and skill ownership.
---

# Skeleton

<!-- source-of-truth: maintaining a skeleton-enabled repo -->

<!-- doc-meta: owner=eng -->

## Repository context

Make `npx --no-install skeleton context "<topic>"` the first repository command. A review bundle from `skeleton review prepare` replaces this step, so do not run `context` while following one. Use `--path` only for a known implementation path and `--staged` for staged-code questions. Returned document, source, and test excerpts are already read; do not read those files again unless an action requires a complete review. A `whole-file` excerpt is the entire file. `reference` lines list every tracked file and line naming an identifier from the request; for a rename or removal, change exactly those lines without searching again. Complete every `action` line and verify it against the final files. Preserve existing work. If a test is returned, edit and run only that test. Otherwise use one combined command to find and read the focused test. Stop when it passes. Do not run Skeleton audits or validation unless the user requested them, the focused test fails, or you are reviewing a pull request (see below). Broader discovery or another context command is reserved for `no-context`, review gaps, omitted evidence, or a failing focused test. A `holdout` line means context is off for this session (a 10% comparison sample): work without it and do not run context again.

A packet with review actions or omitted evidence is incomplete. Resolve the relevant gap before relying on active implementation claims. Preserve historical alternatives and future aspirations as qualified intent. A `current` status means the declared sources are unchanged, not that the document agrees with them; source changes need declared `review-deps` and source-triggered validation in the consumer.

## Source implementation work

For source work, use the returned source excerpt to identify the implementation seam, then locate the nearest focused test with a targeted search. Preserve existing work, make one consistent source/test/document change, then run the focused test after the final edit. Do not replace that final test with a broad audit or an intermediate completion claim.

Do not run Skeleton commands just because Skeleton is installed. They are not a substitute for the focused test.

## Review a pull request

Open the pull request as a draft first, then review it there. Do this for every pull request you open, and when the user asks you to review one with Skeleton. The order is: draft, all reviews, comments, fixes.

1. **Draft.** Push the branch and open a draft pull request, then run `npx --no-install skeleton review prepare --base <base branch>` on the pushed commit. Re-read each listed document whose declared dependencies changed, and update it in the same branch; if it is still correct, say so in the pull request. If that adds a commit, push it and run `review prepare` again.
2. **Human paths.** If the output names human-review paths, name them in the pull request and tell the user they need a person. Never approve them or mark the pull request ready yourself; the agent reviews below still run.
3. **Review.** Get independent reviews with fresh context. `review prepare` prints `<tier> review, <n> reviewer(s)` on stderr. Start exactly `<n>`; do not choose your own number. Use `--run` when `[review] command` is set, which starts them; otherwise give the printed bundle, as its prompt, to `<n>` new sessions or subagents in parallel. No reviewer sees another's report, edits files, or posts.
4. **Comment.** Wait for every review, then change nothing until the findings are on the pull request. Merge the reports: a finding two report counts once. Post one review of type COMMENT, never an approval, pinned to the reviewed commit, with one inline comment per finding: severity, bug class, what breaks and why. When the line is not in the diff, comment on the file, or in the conversation if the file is not in the diff. The review body gives the commit, the number of reviews, and the finding count; post it even with no findings. Before posting, read the existing threads and reply in a matching one instead of opening a second.
5. **Fix.** Then act on every finding. Fix every `important` finding, and fix its bug class everywhere it occurs. For a `decision` finding, keep the change and update the cited document only if the user's request explicitly asked for that behavior change; otherwise leave the thread open and ask the user, quoting the consequence. Without a user request to check, as in CI or `--run`, always ask. Fix the others or give a one-line reason.
6. **Record and resolve.** Keep the whole discussion in the finding's thread: after the fix is pushed, reply with what changed and the commit, or with the reason nothing changed. When a finding is disputed, or the user settles it in chat, write the argument and the decision in the thread too. Reply first, then resolve. Resolve only threads you opened in this flow; leave open anything that waits on a person.
7. **Repeat.** Run at most three review cycles. After the first, run `review prepare --base <last reviewed commit>` and start the number it prints for that new diff; do not reuse the earlier number, and never start fewer because a change looks small. Do not re-report resolved findings. After three cycles, stop and ask the user to re-evaluate the approach. Keep the pull request a draft while a thread is open.

These steps cover posting, replying, and resolving on a pull request you opened. On someone else's, unless the user asked for fixes, change nothing on the branch: skip the draft, document updates, and pushes in step 1, post stale documents as findings, and stop after step 4. If the user says not to post, or there is no pull request to use (no forge access, or they asked for a local review), do the same review and give the findings and their outcomes in your reply instead. Do not open a pull request only to review.

### With an installed code review skill

Skeleton supplies the evidence, the reviewer count, and this order. A code review skill (such as `code-review`) supplies its review method and its posting procedure. Look for one in your available skills, and use it inside the steps above, not as a second round:

- **Reviewing.** When `<n>` is 2 or more and you start the reviewers yourself, tell exactly one of them, after the bundle, to also load that skill and apply its checks. The bundle's report format wins, and that reviewer skips the skill's steps for posting, fixing, or starting more reviewers. The others get the bundle alone.
- **Posting and threads.** Follow the skill's procedure for anchoring and publishing comments, and an installed skill for addressing review threads in step 6. Steps 4 to 6 still decide what gets posted, when fixes start, and what gets resolved.
- **When the user runs that skill themselves** on the same commit, its review takes the place of the reviewer that would load the skill. Still start the others; at least one review always uses the bundle alone.

Without such a skill, the steps are complete as written.

## Skeleton operations

For setup, configuration, auditing, document dependencies, CLI details, or skill ownership, read [references/operations.md](references/operations.md). For a change to Skeleton configuration, run `npx --no-install skeleton route <path>` and then its printed validation command.
