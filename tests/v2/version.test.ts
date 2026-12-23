// Copyright (c) 2026 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, test } from "node:test";

const original = process.env.GIT_COMMIT;

after(() => {
  if (original === undefined) delete process.env.GIT_COMMIT;
  else process.env.GIT_COMMIT = original;
});

test("commit is the GIT_COMMIT the image was built with", async () => {
  process.env.GIT_COMMIT = "b4dd71b48b";
  const { commit } = await import("../../src/v2/version.js?set");
  assert.equal(commit, "b4dd71b48b");
});

test("an empty GIT_COMMIT, the Dockerfile default, means no commit", async () => {
  process.env.GIT_COMMIT = "";
  const { commit } = await import("../../src/v2/version.js?empty");
  assert.equal(commit, undefined);
});
