---
name: fix-bug
description: Reproduce a reported website bug in a real browser, fix the root cause and prove the fix. Use when given a bug report to handle end to end.
argument-hint: <what you did, what happened, what should have happened>
---

Bug: $ARGUMENTS

Nobody is watching, so don't ask questions. Pick the likeliest reading and list your assumptions at the end.

1. **Branch.** Create `fix/<short-name>`.
2. **Reproduce.** Use playwright-cli against the running dev server, and watch the console and network requests. If no server is up, start one with `npm run dev`, and stop it before you finish. If the reported steps don't trigger the bug, vary the data, viewport and timing. If it still won't reproduce, change no code and report NOT REPRODUCED with what you tried.
3. **Pin it.** Turn the reproduction into a regression test, using the repo's own test runner or @playwright/test if it has none. Run it and show it failing for the reported reason before you touch any source.
4. **Fix the root cause** with the smallest change that does it. Don't weaken, skip or delete tests, and don't hide the symptom with waits or catch-alls.
5. **Prove it.** Show the new test passing, then the full suite, typecheck and lint.
6. **Get a second opinion.** Give the bug-verifier agent the bug report word for word, the URL and the branch, but not your theory of the cause. On FAIL, go back to step 4.
7. **Commit** on the branch and don't push. Report the root cause, the files changed, the test output before and after, the verifier's verdict and your assumptions.
