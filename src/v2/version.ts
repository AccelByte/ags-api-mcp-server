// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// Resolve package.json relative to this module so it works for both the
// compiled output (dist/v2/version.js) and tsx dev mode (src/v2/version.ts).
// rootDir is "src", so importing the JSON directly is not an option.
const here = dirname(fileURLToPath(import.meta.url));
const pkgPath = resolve(here, "../../package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
  name: string;
  version: string;
};

export const { name } = pkg;
export const { version } = pkg;

/** The commit the image was built from; undefined outside CI-built images. */
export const commit = process.env.GIT_COMMIT || undefined;
