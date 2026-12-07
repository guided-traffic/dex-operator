// Verifies that the semantic-release dependency set in package-lock.json can
// still produce a release: it drives the two plugins whose contract with the
// conventionalcommits preset breaks when their versions drift apart
// (commit-analyzer and release-notes-generator, each loading the preset)
// through the exact plugin configuration in .releaserc.json, against a
// synthetic commit set.
//
// Why this exists: the semantic-release job runs on pushes to main only, after
// a Renovate bump has merged, so an incompatible plugin set is first exercised
// by a release. The Release Toolchain job's `semantic-release --dry-run` does
// not catch it either: semantic-release ends a pull-request run before the
// first plugin step. The known break: conventional-changelog-conventionalcommits
// 10 needs conventional-changelog-writer 9, while
// @semantic-release/release-notes-generator 14 ships writer 8; with that pair
// every release fails in generateNotes with a handlebars "Missing helper" error
// (or renders empty notes) while every pull-request check is green. The
// Renovate pull request for semantic-release 26 kept root pins that would have
// produced exactly that pair (superseded by commit 0241615). This script
// reproduces the failing step - rendering release notes with the plugins the
// release job loads - so an incompatible bump goes red on the pull request
// instead of on main.
//
// Run via: make test-release-tooling (CI: the release-toolchain job).

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const RELEASERC_URL = new URL("../.releaserc.json", import.meta.url);
const NVMRC_URL = new URL("../.nvmrc", import.meta.url);

// Both workflow jobs that run Node install the version pinned in .nvmrc, so a
// run on another major tests a runtime the release job never uses: the plugins'
// engine ranges and the shared libraries a Node binary links change by major
// (Node 26 needs libatomic.so.1, which Node 24 did not). Same major passes; the
// exact versions are printed so a CI log names the one it ran.
const pinnedNode = (await readFile(NVMRC_URL, "utf8")).trim();
console.log(`    node ${process.version} (.nvmrc pins ${pinnedNode})`);
if (process.versions.node.split(".")[0] !== pinnedNode.split(".")[0]) {
  fail(
    `node ${process.version} runs this check, but .nvmrc pins ${pinnedNode} - use the pinned major (nvm use, fnm use) or update .nvmrc`,
  );
}

// semantic-release 26 loads a plugin through @semantic-release/core, from the
// core's own install first and from the project only when that finds nothing
// (@semantic-release/core lib/plugins/utils.js:
// resolveFrom.silent(__dirname, name) || resolveFrom(cwd, name)). A copy nested
// under the core wins over the project's; a copy nested under
// node_modules/semantic-release is never seen, so there a project pin wins over
// the version semantic-release depends on. release-notes-generator is a
// dependency of semantic-release, not of the core: a root pin of it shadows the
// bundled version. This check resolves the plugins the same way, or it renders
// with a copy the release job never loads. package.json pins neither plugin, so
// both paths reach the versions semantic-release brings.
const projectRequire = createRequire(import.meta.url);
const semanticReleaseRequire = createRequire(
  projectRequire.resolve("semantic-release/package.json"),
);
const pluginLoaderRequire = createRequire(
  join(
    dirname(semanticReleaseRequire.resolve("@semantic-release/core")),
    "lib",
    "plugins",
    "utils.js",
  ),
);

async function loadPlugin(name) {
  let path;
  try {
    path = pluginLoaderRequire.resolve(name);
  } catch {
    path = projectRequire.resolve(name);
  }
  const { version } = JSON.parse(
    await readFile(join(dirname(path), "package.json"), "utf8"),
  );
  console.log(`    ${name} ${version} from ${path.replace(process.cwd() + "/", "")}`);
  return import(pathToFileURL(path).href);
}

// One commit per release type the analyzer must distinguish, subjects chosen
// so the rendered notes can be asserted on.
const COMMITS = [
  {
    hash: "1111111111111111111111111111111111111111",
    message: "fix(controller): requeue a missing connector secret",
  },
  {
    hash: "2222222222222222222222222222222222222222",
    message: "feat(api): add a static client logo URL",
  },
  {
    hash: "3333333333333333333333333333333333333333",
    message:
      "feat(api)!: rename the connector config block\n\nBREAKING CHANGE: spec.config moved",
  },
  {
    hash: "4444444444444444444444444444444444444444",
    message: "chore(deps): update dependency example to v2",
  },
];

const logger = {
  log: () => {},
  error: () => {},
  success: () => {},
  warn: () => {},
};

function fail(message, cause) {
  console.error(`FAIL: ${message}`);
  if (cause) console.error(cause);
  process.exit(1);
}

// Take the plugin configs from .releaserc.json itself so this check cannot
// drift from what the release job actually loads.
function pluginConfigFrom(releaserc, pluginName) {
  for (const entry of releaserc.plugins) {
    if (entry === pluginName) return {};
    if (Array.isArray(entry) && entry[0] === pluginName) return entry[1] ?? {};
  }
  return fail(`${pluginName} is not configured in .releaserc.json`);
}

const releaserc = JSON.parse(await readFile(RELEASERC_URL, "utf8"));

const context = {
  commits: COMMITS,
  logger,
  cwd: process.cwd(),
  options: {
    repositoryUrl: "https://github.com/guided-traffic/dex-operator.git",
  },
  lastRelease: { gitTag: "v1.0.0", gitHead: COMMITS[0].hash, version: "1.0.0" },
  nextRelease: { gitTag: "v2.0.0", gitHead: COMMITS[3].hash, version: "2.0.0" },
};

// Step 1: the analyzer must load the preset and classify the commit set.
const { analyzeCommits } = await loadPlugin("@semantic-release/commit-analyzer");
const analyzerConfig = pluginConfigFrom(
  releaserc,
  "@semantic-release/commit-analyzer",
);

let releaseType;
try {
  releaseType = await analyzeCommits(analyzerConfig, context);
} catch (error) {
  fail("analyzeCommits threw - the commit-analyzer/preset pair is broken", error);
}
if (releaseType !== "major") {
  fail(
    `analyzeCommits returned "${releaseType}" for a commit set containing a BREAKING CHANGE - expected "major"`,
  );
}

// Step 2: the notes generator must render the notes with the writer it ships.
// With writer 8 under preset 10 this step fails: the preset's handlebars
// template calls a helper the installed conventional-changelog-writer does not
// register, so rendering throws "Missing helper".
const { generateNotes } = await loadPlugin(
  "@semantic-release/release-notes-generator",
);
const notesConfig = pluginConfigFrom(
  releaserc,
  "@semantic-release/release-notes-generator",
);

let notes;
try {
  notes = await generateNotes(notesConfig, context);
} catch (error) {
  fail(
    "generateNotes threw - the release-notes-generator/preset/writer set is broken",
    error,
  );
}

// A render that silently drops sections is as broken as one that throws:
// assert the type sections and the commit subjects actually appear.
const mustContain = [
  "Features",
  "Bug Fixes",
  "requeue a missing connector secret",
  "add a static client logo URL",
  "rename the connector config block",
];
for (const needle of mustContain) {
  if (!notes.includes(needle)) {
    fail(
      `rendered release notes are missing "${needle}" - the writer/preset pair renders incomplete notes\n--- rendered notes ---\n${notes}`,
    );
  }
}

console.log("OK: release tooling renders release notes");
console.log(`    analyzeCommits -> ${releaseType}`);
console.log(`    generateNotes  -> ${notes.length} chars, all sections present`);
