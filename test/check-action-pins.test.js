import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { checkActionPins } from "../.github/scripts/check-action-pins.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const scriptPath = path.join(repoRoot, ".github", "scripts", "check-action-pins.mjs");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-kit-pins-"));
after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

let fixtureSeq = 0;
function makeRepo(files) {
  const dir = path.join(tempRoot, `case-${++fixtureSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

const VALID_SHA = "11d5960a326750d5838078e36cf38b85af677262";
const VALID_DIGEST = "223efeb196329b55b3b9a13db144956411dbc18e727e59f681c3e0aede6475cf";

describe("check-action-pins", () => {
  it("accepts valid pinned uses and Debian postgres:17@sha256 service images", () => {
    const dir = makeRepo({
      ".github/workflows/ci.yml": [
        "---",
        "name: CI",
        "on: [push]",
        "jobs:",
        "  unit:",
        "    runs-on: ubuntu-latest",
        "    services:",
        "      postgres:",
        "        # Debian PG 17 digest",
        `        image: postgres:17@sha256:${VALID_DIGEST} # pinned PG`,
        "        ports:",
        "          - 5432:5432",
        "        options: >-",
        '          --health-cmd="pg_isready"',
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "  e2e:",
        "    runs-on: ubuntu-latest",
        "    services:",
        "      postgres:",
        `        image: "postgres:17@sha256:${VALID_DIGEST}"`,
        "      cache:",
        `        image: 'redis:7-alpine@sha256:${VALID_DIGEST}' # non-Postgres image`,
        "      proxy:",
        `        image: postgrest:v12-alpine@sha256:${VALID_DIGEST}`,
        "      pg#1:",
        `        image: "postgres:17@sha256:${VALID_DIGEST}"`,
        "    steps:",
        `      - uses: actions/setup-node@${VALID_SHA} # v4`,
        "      - uses: ./local/action",
        `      - uses: docker://alpine@sha256:${VALID_DIGEST}`,
        "  empty:",
        "    runs-on: ubuntu-latest",
        "    services: { } # empty flow map with spaces",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "  nilsvc:",
        "    runs-on: ubuntu-latest",
        "    services: null",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
      ].join("\n"),
      ".github/actions/build/action.yaml": [
        "name: Local build",
        "runs:",
        "  using: composite",
        "  steps:",
        `    - uses: actions/cache@${VALID_SHA} # v4.0.0`,
      ].join("\n"),
    });

    const result = checkActionPins(dir);
    assert.equal(result.ok, true);
    assert.equal(result.usesSeen, 7);
    assert.equal(result.imagesSeen, 5);
    assert.deepEqual(result.messages, []);
    assert.match(result.summary, /7 action references and 5 service images are pinned/);
  });

  it("ignores image and uses lines inside block scalars, env, with, and container", () => {
    const dir = makeRepo({
      ".github/workflows/backup-runner.yml": [
        "name: Backup runner",
        "env:",
        "  services:",
        "    postgres:",
        "      image: postgres:17",
        "jobs:",
        "  restore:",
        "    runs-on: ubuntu-latest",
        "    container:",
        "      image: node:22",
        "    services:",
        "      postgres:",
        `        image: postgres:17@sha256:${VALID_DIGEST}`,
        "        env:",
        "          image: not-a-service-image",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "        with:",
        "          image: postgres:17-alpine",
        "      - name: Run docker drill",
        "        env:",
        "          services:",
        "            postgres:",
        "              image: postgres:17-alpine",
        "        run: |",
        "          docker run postgres:17-alpine",
        "          services:",
        "            postgres:",
        "              image: postgres:17",
        "          uses: actions/checkout@v4",
        "      - name: Folded scalar",
        "        run: >-",
        "          services:",
        "            postgres:",
        "              image: postgres:17",
        "          uses: actions/checkout@v4",
        "      - |",
        "        services:",
        "          postgres:",
        "            image: postgres:17",
        "        uses: actions/checkout@v4",
      ].join("\n"),
    });

    const result = checkActionPins(dir);
    assert.equal(result.ok, true);
    assert.equal(result.usesSeen, 1);
    assert.equal(result.imagesSeen, 1);
  });

  it("fails with file:line when a service image uses a floating tag instead of @sha256", () => {
    const dir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  job#1:",
        "    services:",
        "      ns:pg:",
        "        image: postgres:17",
        "        options: >-",
        "          --health-cmd=pg_isready",
        "      cache:",
        "        image: redis:7",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
      ].join("\n"),
    });

    const result = checkActionPins(dir);
    assert.equal(result.ok, false);
    assert.equal(result.unpinnedImages.length, 2);
    assert.equal(result.alpinePostgres.length, 0);
    const joined = result.messages.join("\n");
    assert.match(joined, /not pinned to a "@sha256:<64-hex>" digest/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:5: image: postgres:17/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:9: image: redis:7/);
  });

  it("rejects digest-pinned -alpine PostgreSQL images case-insensitively with file:line", () => {
    const dir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  a:",
        "    services:",
        "      postgres:",
        `        image: postgres:17-alpine@sha256:${VALID_DIGEST}`,
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "  b:",
        "    services:",
        "      db:",
        `        image: "docker.io/library/Postgres:17-Alpine@sha256:${VALID_DIGEST}"`,
        "  c:",
        "    services:",
        "      pg:",
        `        image: bitnami/postgresql:alpine@sha256:${VALID_DIGEST}`,
      ].join("\n"),
    });

    const result = checkActionPins(dir);
    assert.equal(result.ok, false);
    assert.equal(result.unpinnedImages.length, 0);
    assert.equal(result.alpinePostgres.length, 3);
    const joined = result.messages.join("\n");
    assert.match(joined, /PostgreSQL service image\(s\) use -alpine/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:5:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:11:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:15:/);
  });

  it("fails on empty, malformed, and inline flow service image entries", () => {
    const dir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    services:",
        "      a:",
        '        image: ""',
        "      b:",
        "        image: # missing",
        "      c:",
        `        image: "postgres:17@sha256:${VALID_DIGEST}`,
        "      d:",
        `        image: postgres:17@sha256:${VALID_DIGEST}#nospace`,
        "      e:",
        "        image: postgres:17@sha256:abcd",
        "      f:",
        `        image: docker://postgres:17@sha256:${VALID_DIGEST}`,
        "      g:",
        `        image:"postgres:17@sha256:${VALID_DIGEST}"`,
        "      svcflow: { image: postgres:17 }",
        "  flow:",
        "    services: { postgres: { image: postgres:17 } }",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "  jobflow: { services: { postgres: { image: postgres:17 } } }",
      ].join("\n"),
      ".github/workflows/jobs-flow.yml": [
        "jobs: { verify: {",
        "  services: {",
        "    postgres: {",
        "      image: postgres:17",
        "    }",
        "  }",
        "} }",
        "unused:",
        "  steps:",
        `    - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
      ].join("\n"),
    });

    const result = checkActionPins(dir);
    assert.equal(result.ok, false);
    assert.equal(result.unpinnedImages.length, 12);
    const joined = result.messages.join("\n");
    assert.match(joined, /\.github\/workflows\/ci\.yml:5:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:17:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:18:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:20:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:23:/);
    assert.match(joined, /\.github\/workflows\/jobs-flow\.yml:1:/);
  });

  it("resets document stack at --- so post-document indented jobs are still checked", () => {
    const dir = makeRepo({
      ".github/workflows/multi-doc.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "---",
        "  jobs:",
        "    second:",
        "      services:",
        "        postgres:",
        "          image: postgres:17",
      ].join("\n"),
    });
    const result = checkActionPins(dir);
    assert.equal(result.ok, false);
    assert.equal(result.unpinnedImages.length, 1);
    assert.match(result.messages.join("\n"), /\.github\/workflows\/multi-doc\.yml:10:/);
  });

  it("preserves uses checks when unpinned, malformed, missing space, or absent", () => {
    const badUsesDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        "      - uses: actions/checkout@v4 # v4.4.0",
        `      - uses: actions/setup-node@${VALID_SHA} # main`,
        "      - uses: docker://alpine:3.20",
        '      - uses: "actions/cache@v4',
        "      - uses: actions/upload-artifact@v4",
        "      - uses:actions/checkout@v4",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
      ].join("\n"),
      ".github/actions/bad/action.yml": [
        "runs:",
        "  using: composite",
        "  steps:",
        "    - uses: actions/checkout@v4 # v4.4.0",
      ].join("\n"),
    });
    const badUses = checkActionPins(badUsesDir);
    assert.equal(badUses.ok, false);
    assert.equal(badUses.usesSeen, 8);
    assert.equal(badUses.unpinnedUses.length, 7);
    const joined = badUses.messages.join("\n");
    assert.match(joined, /action reference\(s\) not pinned to a full commit SHA/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:4:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:5:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:6:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:7:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:8:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:9:/);
    assert.match(joined, /\.github\/actions\/bad\/action\.yml:4:/);

    const noUsesDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    services:",
        "      postgres:",
        `        image: postgres:17@sha256:${VALID_DIGEST}`,
        "    steps:",
        "      - run: |",
        `          uses: actions/checkout@${VALID_SHA} # v4.4.0`,
      ].join("\n"),
    });
    const noUses = checkActionPins(noUsesDir);
    assert.equal(noUses.ok, false);
    assert.equal(noUses.usesSeen, 0);
    assert.match(noUses.messages.join("\n"), /found no `uses:` lines under \.github\//);
  });

  it("runs cleanly as a CLI against a fixture repo and mule-fleet-kit repo root", () => {
    const passDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    services:",
        "      postgres:",
        `        image: postgres:17@sha256:${VALID_DIGEST}`,
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
      ].join("\n"),
    });
    const passRun = spawnSync(process.execPath, [scriptPath], { cwd: passDir, encoding: "utf8" });
    assert.equal(passRun.status, 0, passRun.stderr);
    assert.match(passRun.stdout, /all 1 action references and 1 service images are pinned\./);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    services:",
        "      postgres:",
        "        image: postgres:17",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
      ].join("\n"),
    });
    const failRun = spawnSync(process.execPath, [scriptPath], { cwd: failDir, encoding: "utf8" });
    assert.equal(failRun.status, 1);
    assert.match(failRun.stderr, /\.github[\\/]workflows[\\/]ci\.yml:5: image: postgres:17/);

    const repoRun = spawnSync(process.execPath, [scriptPath], { cwd: repoRoot, encoding: "utf8" });
    assert.equal(repoRun.status, 0, repoRun.stderr);
    assert.match(repoRun.stdout, /all \d+ action references and 0 service images are pinned\./);
  });

  it("enforces --ignore-scripts on single-line workflow run: npm ci with any flag order", () => {
    const passDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      # - run: npm ci",
        "      - name: Install default",
        "        run: npm ci --ignore-scripts",
        "      - name: Include dev before flag",
        "        run: npm ci --include=dev --ignore-scripts",
        "      - name: Omit dev after flag",
        "        run: npm ci --ignore-scripts --omit=dev",
        "      - name: Flag before subcommand and rebuild",
        "        run: npm --ignore-scripts ci && npm rebuild better-sqlite3",
        "      - name: Prefix flag before ci",
        "        run: npm --prefix web ci --ignore-scripts=true",
        "      - name: Non-ci npm commands and step name mentioning npm ci",
        "        run: npm run ci && npm rebuild better-sqlite3 && echo \"npm ci\"",
      ].join("\n"),
    });
    const pass = checkActionPins(passDir);
    assert.equal(pass.ok, true, pass.messages.join("\n"));
    assert.equal(pass.npmCiSeen, 5);
    assert.deepEqual(pass.unsafeNpmCi, []);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      - run: npm ci",
        "      - run: npm ci --include=dev && npm rebuild better-sqlite3",
        "      - run: npm ci --ignore-scripts && npm ci --omit=dev",
        "      - run: echo ok || npm ci",
        "      - run: echo ok; npm ci | cat",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.npmCiSeen, 6);
    assert.equal(fail.unsafeNpmCi.length, 5);
    const joined = fail.messages.join("\n");
    assert.match(joined, /missing "--ignore-scripts"/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:5:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:6:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:7:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:8:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:9:/);
  });

  it("checks multiline block, plain, quoted, flow, and composite-action run: values", () => {
    const passDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      - name: Literal block with comment and continuation",
        "        run: |",
        "          # npm ci without flag in a shell comment",
        "          # echo ok; npm ci",
        "          echo '",
        "          npm ci",
        "          '",
        "          npm ci \\",
        "            --include=dev \\",
        "            --ignore-scripts 2>&1",
        "      - name: Folded block scalar",
        "        run: >-",
        "          npm ci",
        "          --ignore-scripts",
        "      - name: Multiline plain scalar",
        "        run:",
        "          npm ci",
        "          --ignore-scripts",
        "      - name: Quoted scalar",
        '        run: "npm ci --ignore-scripts" # comment',
        "      - { name: Flow step, run: 'npm ci --ignore-scripts' }",
        "      - uses: ./local/action",
        "        with:",
        "          run: npm ci",
      ].join("\n"),
      ".github/actions/setup/action.yml": [
        "name: Setup",
        "runs:",
        "  using: composite",
        "  steps:",
        "    - run: |",
        "        npm ci --ignore-scripts",
        "      shell: bash",
      ].join("\n"),
    });
    const pass = checkActionPins(passDir);
    assert.equal(pass.ok, true, pass.messages.join("\n"));
    assert.equal(pass.npmCiSeen, 6);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      - name: Literal block missing flag",
        "        run: |",
        "          echo start",
        "          npm ci --include=dev",
        "          npm ci",
        "          --ignore-scripts",
        "      - name: Folded block missing flag",
        "        run: >-",
        "          echo start &&",
        "          npm ci --include=dev &&",
        "          npm run build",
        "      - name: Multiline plain missing flag",
        "        run:",
        "          npm ci",
        "          --include=dev",
        "      - name: Multiline double-quoted missing flag",
        '        run: "npm ci',
        '          --include=dev"',
        '      - { name: Flow step bad, run: "npm ci" }',
      ].join("\n"),
      ".github/actions/setup/action.yaml": [
        "runs:",
        "  using: composite",
        "  steps:",
        "    - run: |",
        "        npm ci --include=dev",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.npmCiSeen, 7);
    assert.equal(fail.unsafeNpmCi.length, 7);
    const joined = fail.messages.join("\n");
    assert.match(joined, /\.github\/workflows\/ci\.yml:8:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:9:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:14:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:18:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:21:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:23:/);
    assert.match(joined, /\.github\/actions\/setup\/action\.yaml:5:/);
  });

  it("rejects shell bypasses around npm ci while allowing legitimate non-commands", () => {
    const passDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      - run: echo 'npm ci' && echo \"npm ci\" && echo '$(npm ci)'",
        "      - run: npm --prefix ci install && npm rebuild better-sqlite3",
      ].join("\n"),
    });
    const pass = checkActionPins(passDir);
    assert.equal(pass.ok, true, pass.messages.join("\n"));
    assert.equal(pass.npmCiSeen, 0);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      - run: npm ci # --ignore-scripts",
        "      - run: |",
        "          npm ci # --ignore-scripts",
        "          npm \\",
        "            ci",
        "      - run: npm ci -- --ignore-scripts",
        "      - run: npm ci --ignore-scripts=false",
        "      - run: npm ci --ignore-scripts --no-ignore-scripts",
        "      - run: npm ci --cache --ignore-scripts",
        "      - run: npm ci > --ignore-scripts",
        "      - run: npm clean-install",
        "      - run: npm ic",
        "      - run: NODE_ENV=test npm ci",
        "      - run: env NODE_ENV=test npm ci",
        "      - run: if npm ci; then echo ok; fi",
        '      - run: sh -c "npm ci --include=dev"',
        "      - run: echo $(npm ci)",
        "      - run: (cd web && npm ci)",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.npmCiSeen, 16);
    assert.equal(fail.unsafeNpmCi.length, 16);
    const joined = fail.messages.join("\n");
    for (const line of [5, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]) {
      assert.match(joined, new RegExp(`\\.github/workflows/ci\\.yml:${line}:`));
    }
  });

  it("enforces --ignore-scripts in root render.yaml command keys while skipping comments", () => {
    const validWorkflow = [
      "jobs:",
      "  verify:",
      "    steps:",
      `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
    ].join("\n");

    const passDir = makeRepo({
      ".github/workflows/ci.yml": validWorkflow,
      "render.yaml": [
        "services:",
        "  - type: web",
        "    name: mule-example",
        "    # makes plain `npm ci` prune devDependencies",
        "    # buildCommand: npm ci",
        "    buildCommand: npm ci --include=dev --ignore-scripts && npm rebuild better-sqlite3 && npm run verify",
        "    startCommand: node dist/server.js",
        "  - type: worker",
        "    name: mule-workback",
        "    buildCommand: >-",
        "      node scripts/configure-github-https.mjs &&",
        "      npm ci --include=dev --ignore-scripts &&",
        "      npm run verify:build",
        "    envVars:",
        "      - key: DOC_NOTE",
        '        value: "run npm ci locally"',
      ].join("\n"),
    });
    const pass = checkActionPins(passDir);
    assert.equal(pass.ok, true, pass.messages.join("\n"));
    assert.equal(pass.npmCiSeen, 2);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": validWorkflow,
      "render.yaml": [
        "services:",
        "  - type: web",
        "    name: mule-a",
        "    buildCommand: npm ci --include=dev && npm run verify",
        "    preDeployCommand: npm ci && npm run migrate",
        "  - type: web",
        "    name: mule-workback",
        "    buildCommand: >-",
        "      node scripts/configure-github-https.mjs &&",
        "      npm ci --include=dev &&",
        "      npm run verify:build",
        "  - type: cron",
        "    name: mule-cron",
        "    startCommand: npm ci && node dist/job.js",
        "  - type: web",
        "    name: mule-docker",
        "    dockerCommand: npm ci --omit=dev",
        '  - { type: web, name: mule-flow, buildCommand: "npm ci --include=dev" }',
        "  - type: web",
        "    name: mule-comment-bypass",
        "    buildCommand: npm ci # comment",
        "      --ignore-scripts",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.npmCiSeen, 7);
    assert.equal(fail.unsafeNpmCi.length, 7);
    const joined = fail.messages.join("\n");
    assert.match(joined, /render\.yaml:4:/);
    assert.match(joined, /render\.yaml:5:/);
    assert.match(joined, /render\.yaml:10:/);
    assert.match(joined, /render\.yaml:14:/);
    assert.match(joined, /render\.yaml:17:/);
    assert.match(joined, /render\.yaml:18:/);
    assert.match(joined, /render\.yaml:21:/);
  });

  it("enforces --ignore-scripts in root Dockerfile RUN instructions", () => {
    const validWorkflow = [
      "jobs:",
      "  verify:",
      "    steps:",
      `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
    ].join("\n");

    const passDir = makeRepo({
      ".github/workflows/ci.yml": validWorkflow,
      Dockerfile: [
        "FROM node:22 AS build",
        "# RUN npm ci",
        'ENV NOTE="line 1 \\',
        'RUN npm ci"',
        "COPY <<EOF /tmp/readme.txt",
        "RUN npm ci",
        "EOF",
        "RUN npm ci --include=dev --ignore-scripts",
        "RUN npm ci \\",
        "  # disable install scripts",
        "  --omit=dev \\",
        "  --ignore-scripts && \\",
        "  npm cache clean --force",
        "RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts",
        "RUN <<EOF",
        "# install",
        "npm ci --ignore-scripts",
        "EOF",
        'RUN ["npm", "ci", "--omit=dev", "--ignore-scripts"]',
        'RUN ["sh", "-c", "npm ci --ignore-scripts && npm rebuild better-sqlite3"]',
      ].join("\n"),
    });
    const pass = checkActionPins(passDir);
    assert.equal(pass.ok, true, pass.messages.join("\n"));
    assert.equal(pass.npmCiSeen, 6);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": validWorkflow,
      Dockerfile: [
        "FROM node:22 AS build",
        "RUN npm ci --include=dev",
        "RUN npm ci --omit=dev && npm cache clean --force",
        "run npm ci",
        "RUN npm ci \\",
        "  # --ignore-scripts",
        "  --include=dev",
        "RUN echo setup && \\",
        "  npm ci --include=dev && \\",
        "  npm run build",
        "RUN --mount=type=cache,target=/root/.npm npm ci --include=dev",
        "RUN <<-EOF",
        "\techo start",
        "\tnpm ci --include=dev",
        "\tEOF",
        'RUN ["npm", "ci", "--omit=dev"]',
        'RUN ["sh", "-c", "npm ci --include=dev"]',
        "RUN [ -f package-lock.json ] && npm ci",
        "RUN npm ci \\\\",
        "--ignore-scripts",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.npmCiSeen, 11);
    assert.equal(fail.unsafeNpmCi.length, 11);
    const joined = fail.messages.join("\n");
    for (const line of [2, 3, 4, 5, 9, 11, 14, 16, 17, 18, 19]) {
      assert.match(joined, new RegExp(`Dockerfile:${line}:`));
    }
  });

  it("exits 1 via CLI with file:line across workflow, render.yaml, and Dockerfile", () => {
    const dir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      - run: npm ci",
      ].join("\n"),
      "render.yaml": [
        "services:",
        "  - type: web",
        "    buildCommand: npm ci --include=dev && npm run verify",
      ].join("\n"),
      Dockerfile: ["FROM node:22", "RUN npm ci --omit=dev"].join("\n"),
    });
    const run = spawnSync(process.execPath, [scriptPath], { cwd: dir, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /3 npm ci command\(s\) missing "--ignore-scripts"/);
    assert.match(run.stderr, /\.github\/workflows\/ci\.yml:5: - run: npm ci/);
    assert.match(run.stderr, /render\.yaml:3: buildCommand: npm ci --include=dev && npm run verify/);
    assert.match(run.stderr, /Dockerfile:2: RUN npm ci --omit=dev/);

    const repoResult = checkActionPins(repoRoot);
    assert.equal(repoResult.ok, true, repoResult.messages.join("\n"));
    assert.equal(repoResult.npmCiSeen, 2);
  });

  it("terminates cleanly on malformed flow mappings, stray pipes, and unclosed quotes", () => {
    const dir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      - { : , 'a' b, run: npm ci | grep --ignore-scripts }",
        '      - run: "npm ci | unclosed',
      ].join("\n"),
      "render.yaml": [
        "services: [ { : , buildCommand: npm ci | cat } ]",
      ].join("\n"),
    });
    const res = checkActionPins(dir);
    assert.equal(res.ok, false);
    assert.equal(res.npmCiSeen, 3);
    assert.equal(res.unsafeNpmCi.length, 3);
  });

  it("handles next-line quoted/commented YAML scalars, >2 indent, and multiline/nested flow", () => {
    const validUses = `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`;
    const passDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        validUses,
        "      - { uses: ./local/action, with: { run: npm ci } }",
        "      - uses: ./local/action",
        "        with:",
        "          items:",
        "            - { run: npm ci }",
        "      - name: Single-quoted multiline valid",
        "        run: 'npm ci",
        "          --ignore-scripts'",
        "  steps:",
        "    steps:",
        validUses,
        "      - name: Job literally named steps",
        "        env:",
        "          note: '{ run: npm ci }'",
        "        run: echo ok",
      ].join("\n"),
      "render.yaml": [
        "services:",
        "  - type: web",
        "    name: app",
        "    buildCommand: npm ci --ignore-scripts",
        "    envVars:",
        "      - key: DOCS",
        '        value: "example:',
        '          buildCommand: npm ci"',
      ].join("\n"),
    });
    const pass = checkActionPins(passDir);
    assert.equal(pass.ok, true, pass.messages.join("\n"));
    assert.equal(pass.npmCiSeen, 2);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        validUses,
        "      - name: Next-line quoted scalar",
        "        run:",
        '          "npm ci"',
        "      - name: Comment on key line",
        "        run: # install deps",
        "          npm ci",
        "      - name: Indented comment before value",
        "        run:",
        "          # install deps",
        "          npm ci",
        "      - name: Folded explicit indent >2",
        "        run: >2",
        "            npm ci",
        "          --ignore-scripts",
        "      - name: Folded explicit indent comment",
        "        run: >2",
        "            # comment",
        "          npm ci",
        "      - name: Multiline single-quoted missing flag",
        "        run: 'npm ci",
        "          --include=dev'",
        "      - {",
        "          run: npm ci,",
        "          name: Multiline flow step",
        "        }",
        "  inline:",
        '    steps: [{ run: "npm ci" }]',
        "  multiline_steps:",
        "    steps: [",
        "      {",
        "        run: npm ci",
        "      }",
        "    ]",
      ].join("\n"),
      "render.yaml": [
        "services:",
        "  - type: web",
        "    buildCommand:",
        "      'npm ci'",
        "  - type: web",
        "    buildCommand: # comment",
        "      npm ci",
        "  - {",
        "      type: web,",
        "      buildCommand: npm ci,",
        "      startCommand: node index.js",
        "    }",
        "  - {",
        "      type: web,",
        "      buildCommand: npm ci}",
        "  - type: web",
        '    name: "unclosed',
        "    buildCommand: npm ci",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.npmCiSeen, 14);
    assert.equal(fail.unsafeNpmCi.length, 14);
    const joined = fail.messages.join("\n");
    for (const line of [7, 10, 14, 17, 22, 24, 27, 31, 35]) {
      assert.match(joined, new RegExp(`\\.github/workflows/ci\\.yml:${line}:`));
    }
    for (const line of [4, 7, 10, 15, 18]) {
      assert.match(joined, new RegExp(`render\\.yaml:${line}:`));
    }
  });

  it("handles advanced shell flags, wrappers, heredocs, GHA expressions, and exact line numbers", () => {
    const validUses = `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`;
    const passDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        validUses,
        "      - run: npm ci ${{ inputs.prod && '--omit=dev' || '--include=dev' }} --ignore-scripts",
        "      - run: npm ci --prefix=${{ join(matrix.dirs, '/') }} --ignore-scripts",
        "      - run: npm ci --no-audit --no-fund --ignore-scripts",
        "      - run: npm ci >| /tmp/out.log --ignore-scripts",
        "      - run: npm ci > >(tee install.log) --ignore-scripts",
        "      - name: Non-shell heredoc docs",
        "        run: |",
        "          cat <<'EOF' > INSTALL.md",
        "          npm ci",
        "          EOF",
        "          echo ok",
      ].join("\n"),
    });
    const pass = checkActionPins(passDir);
    assert.equal(pass.ok, true, pass.messages.join("\n"));
    assert.equal(pass.npmCiSeen, 5);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        validUses,
        "      - run: npm ci --ignore-scripts false",
        "      - run: npm --ignore-scripts false ci",
        "      - run: npm --fetch-retries 5 ci",
        "      - run: npm --color always ci",
        "      - run: npm --location project ci",
        "      - run: npm --audit false ci",
        "      - run: npm --fund false ci",
        "      - run: npm --progress false ci",
        "      - run: npm ci --cafile --ignore-scripts",
        "      - run: npm cit",
        "      - run: npm install-ci-test",
        "      - run: npm clean-install-test",
        "      - run: npm install-clean",
        "      - run: npm cleanInstall",
        "      - run: until npm ci; do sleep 1; done",
        "      - run: while npm ci; do break; done",
        "      - run: if true; then npm ci; fi",
        "      - run: npm ci <<< --ignore-scripts",
        "      - run: <<< foo npm ci",
        '      - run: sh -c -- "npm ci"',
        '      - run: sh -c -e "npm ci"',
        '      - run: sh -co pipefail "npm ci"',
        '      - run: bash -c -o pipefail "npm ci"',
        '      - run: env -S "npm ci"',
        "      - run: timeout 300 npm ci",
        "      - run: nice -n 10 npm ci",
        "      - run: exec -a mynpm npm ci",
        "      - run: sudo --user root npm ci",
        "      - run: env --chdir web npm ci",
        "      - run: corepack npm ci",
        "      - run: command npm ci",
        "      - run: /usr/local/bin/npm ci",
        "      - run: npm.cmd ci",
        "      - run: echo $'it\\'s ok' && npm ci",
        "      - run: npm $'ci'",
        "      - run: yes | npm ci",
        "      - run: npm ci | grep --ignore-scripts",
        "      - run: npm ci |& grep --ignore-scripts",
        "      - run: npm ci & echo --ignore-scripts",
        "      - run: echo `npm ci`",
        '      - run: echo "`npm ci`"',
        "      - run: |",
        "          echo start && \\",
        "          npm ci",
        "      - run: |",
        "          sh -c '",
        "            echo a",
        "            npm ci",
        "          '",
        "      - run: |",
        "          bash <<EOF",
        "          npm ci",
        "          EOF",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.npmCiSeen, 44);
    assert.equal(fail.unsafeNpmCi.length, 44);
    const joined = fail.messages.join("\n");
    for (let line = 5; line <= 45; line += 1) {
      assert.match(joined, new RegExp(`\\.github/workflows/ci\\.yml:${line}:`));
    }
    assert.match(joined, /\.github\/workflows\/ci\.yml:48: npm ci/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:52: npm ci/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:56: npm ci/);
  });

  it("handles Dockerfile shell/non-shell heredocs, quoted --mount, ONBUILD RUN, and non-COPY <<", () => {
    const validWorkflow = [
      "jobs:",
      "  verify:",
      "    steps:",
      `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
    ].join("\n");

    const passDir = makeRepo({
      ".github/workflows/ci.yml": validWorkflow,
      Dockerfile: [
        "FROM node:22",
        "RUN cat <<EOF > /tmp/README.md",
        "RUN npm ci",
        "EOF",
        "RUN <<EOF cat > /tmp/doc.txt",
        "npm ci",
        "EOF",
        "COPY <<EOF1 <<EOF2 /tmp/",
        "hello",
        "EOF1",
        "RUN npm ci",
        "EOF2",
      ].join("\n"),
    });
    const pass = checkActionPins(passDir);
    assert.equal(pass.ok, true, pass.messages.join("\n"));
    assert.equal(pass.npmCiSeen, 0);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": validWorkflow,
      Dockerfile: [
        "FROM node:22",
        'LABEL note="shift <<left in docs"',
        "RUN npm ci",
        "RUN bash <<EOF",
        "npm ci",
        "EOF",
        "RUN sh -e <<'SCRIPT'",
        "npm ci --omit=dev",
        "SCRIPT",
        "RUN <<\\EOF",
        "npm ci",
        "EOF",
        "RUN <<END-SCRIPT",
        "npm ci",
        "END-SCRIPT",
        'RUN --mount=type=cache,target="/root/my cache" npm ci',
        "ONBUILD RUN npm ci",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.npmCiSeen, 7);
    assert.equal(fail.unsafeNpmCi.length, 7);
    const joined = fail.messages.join("\n");
    for (const line of [3, 5, 8, 11, 14, 16, 17]) {
      assert.match(joined, new RegExp(`Dockerfile:${line}:`));
    }
  });

  it("checks uses: inside multiline and single-line flow steps without regressing origin/main", () => {
    const passDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  flow_only:",
        "    steps: [",
        "      {",
        `        uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      }",
        "    ]",
        "  flow_mixed:",
        "    steps:",
        "      - {",
        `          uses: actions/checkout@${VALID_SHA}, # v4.4.0`,
        "          run: npm ci --ignore-scripts",
        "        }",
        "      - { uses: ./local/action, with: { uses: actions/setup-node@v4 } }",
      ].join("\n"),
    });
    const pass = checkActionPins(passDir);
    assert.equal(pass.ok, true, pass.messages.join("\n"));
    assert.equal(pass.usesSeen, 3);
    assert.equal(pass.npmCiSeen, 1);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      - {",
        "          uses: actions/setup-node@v4",
        "        }",
        "      - { uses: actions/cache@v4 }",
        "  flow_list:",
        "    steps: [",
        "      {",
        "        uses: actions/upload-artifact@v4",
        "      }",
        "    ]",
      ].join("\n"),
      ".github/actions/composite/action.yml": [
        "runs:",
        "  using: composite",
        "  steps:",
        "    - {",
        "        uses: actions/setup-node@v4",
        "      }",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.usesSeen, 5);
    assert.equal(fail.unpinnedUses.length, 4);
    const joined = fail.messages.join("\n");
    assert.match(joined, /\.github\/workflows\/ci\.yml:6:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:8:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:12:/);
    assert.match(joined, /\.github\/actions\/composite\/action\.yml:5:/);
  });

  it("terminates unclosed quoted scalars and unclosed flow steps on dedent (never fails open)", () => {
    const wfDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  unclosed_double:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        '      - run: "echo unclosed',
        "  unclosed_single:",
        "    steps:",
        "      - run: 'echo unclosed",
        "  unclosed_flow_step:",
        "    steps:",
        "      - { name: bad",
        "      - uses: actions/setup-node@v4",
        "  unclosed_flow_list:",
        "    steps: [",
        "      { name: bad",
        "  downstream:",
        "    services:",
        "      postgres:",
        "        image: postgres:17",
        "    steps:",
        "      - uses: actions/cache@v4",
        "      - run: npm ci",
      ].join("\n"),
      "render.yaml": [
        "services:",
        "  - type: web",
        '    buildCommand: "echo unclosed',
        "    startCommand: npm ci",
        "  - { name: bad",
        "  - type: web",
        "    buildCommand: npm ci --include=dev",
      ].join("\n"),
    });
    const res = checkActionPins(wfDir);
    assert.equal(res.ok, false);
    assert.equal(res.unpinnedImages.length, 1);
    assert.equal(res.unpinnedUses.length, 2);
    assert.equal(res.unsafeNpmCi.length, 3);
    const joined = res.messages.join("\n");
    assert.match(joined, /\.github\/workflows\/ci\.yml:12:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:19:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:21:/);
    assert.match(joined, /\.github\/workflows\/ci\.yml:22:/);
    assert.match(joined, /render\.yaml:4:/);
    assert.match(joined, /render\.yaml:7:/);
  });

  it("handles multiline and next-line values inside flow mappings", () => {
    const validUses = `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`;
    const failDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        validUses,
        "      - {",
        "          run:",
        "            npm ci",
        "        }",
        "      - {",
        "          run: npm",
        "            ci",
        "        }",
        "      - {",
        '          run: "npm',
        '            ci"',
        "        }",
        "      - {",
        "          run: 'npm",
        "            ci'",
        "        }",
        "      - {",
        "          uses:",
        "            actions/setup-node@v4",
        "        }",
      ].join("\n"),
      "render.yaml": [
        "services:",
        "  - {",
        "      buildCommand:",
        "        npm ci",
        "    }",
        "  - {",
        "      buildCommand: npm",
        "        ci",
        "    }",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.npmCiSeen, 6);
    assert.equal(fail.unsafeNpmCi.length, 6);
    assert.equal(fail.unpinnedUses.length, 1);
    const joined = fail.messages.join("\n");
    for (const line of [7, 10, 14, 18]) {
      assert.match(joined, new RegExp(`\\.github/workflows/ci\\.yml:${line}:`));
    }
    assert.match(joined, /\.github\/workflows\/ci\.yml:23:/);
    assert.match(joined, /render\.yaml:4:/);
    assert.match(joined, /render\.yaml:7:/);
  });

  it("handles path-qualified wrappers and sh -oc short-flag clusters", () => {
    const failDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "      - run: /usr/bin/env npm ci",
        '      - run: /usr/bin/env -S "npm ci"',
        "      - run: /usr/bin/sudo npm ci",
        "      - run: /usr/bin/timeout 60 npm ci",
        "      - run: /usr/bin/nice -n 5 npm ci",
        "      - run: /usr/local/bin/corepack npm ci",
        "      - run: sh -oc pipefail 'npm ci'",
        "      - run: bash -eo pipefail -c 'npm ci'",
        "      - run: sh -o pipefail -c 'npm ci'",
        "      - run: sh +o errexit -c 'npm ci'",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.npmCiSeen, 10);
    assert.equal(fail.unsafeNpmCi.length, 10);
    const joined = fail.messages.join("\n");
    for (let line = 5; line <= 14; line += 1) {
      assert.match(joined, new RegExp(`\\.github/workflows/ci\\.yml:${line}:`));
    }
  });

  it("handles YAML 1.2 flow quotes with #, implicit sequence pairs, comments, colons, indented ---, and bash/env clusters", () => {
    const validUses = `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`;
    const passDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  a:",
        "    steps:",
        validUses,
        "  b:",
        "    steps: [",
        `      { uses: actions/checkout@${VALID_SHA} }, # v4.4.0`,
        "      { run: echo ok }",
        "    ]",
        "  c:",
        "    steps: [",
        `      uses: actions/checkout@${VALID_SHA} # v4.4.0`,
        "    ]",
      ].join("\n"),
      "render.yaml": [
        "services:",
        "  - {",
        "      type: web,",
        "      domains: [ buildCommand:npm ci ],",
        "      buildCommand: npm ci --ignore-scripts",
        "    }",
      ].join("\n"),
    });
    const pass = checkActionPins(passDir);
    assert.equal(pass.ok, true, pass.messages.join("\n"));
    assert.equal(pass.usesSeen, 3);
    assert.equal(pass.npmCiSeen, 1);

    const failDir = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        validUses,
        "      - {",
        '          name: "step',
        '            #1",',
        "          uses: actions/setup-node@v4,",
        "          run: npm ci",
        "        }",
        "      - {",
        "          with: {",
        "            paths: [",
        "              dist # see note [1",
        "            ]",
        "          },",
        "          uses: actions/cache@v4,",
        "          run: npm ci",
        "        }",
        "      - {",
        "          with: {",
        "            args: [",
        '              "hello',
        '               world',
        '              "]',
        "          },",
        "          uses: actions/upload-artifact@v4,",
        "          run: npm ci",
        "        }",
        "      - {",
        "          with: { list: [",
        '            a:"b',
        "          ] },",
        "          uses: actions/download-artifact@v4,",
        "          run: npm ci",
        "        }",
        "      - {",
        "          uses: [ actions/setup-node@v4 ]",
        "        }",
        "      - {",
        "          with: { a: [ 1 },",
        "          uses: actions/setup-python@v5,",
        "          run: npm ci",
        "        }",
        "      -",
        "        {",
        "       name: step, run: npm ci",
        "        }",
        "      - name: Print banner",
        '        run: "echo',
        "          ---",
        '          && npm ci"',
        "      - run: bash -O extglob -c 'npm ci'",
        "      - run: bash +O globstar -c 'npm ci'",
        "      - run: bash -oo errexit pipefail -c 'npm ci'",
        "      - run: bash --rcfile /dev/null -c 'npm ci'",
        "      - run: /usr/bin/env --split-string='npm ci'",
        "      - run: /usr/bin/env -S'npm ci'",
        "      - run: /usr/bin/env -iS '/usr/local/bin/npm ci'",
        "      - run: /usr/bin/env -iu FOO /usr/local/bin/npm ci",
        "      - run: /usr/bin/env -iC . /usr/local/bin/npm ci",
        "      - run: exec -ca mynpm npm ci",
        "      - run: sudo -Eu root npm ci",
        "  implicit_seq:",
        "    steps: [",
        "      uses: actions/setup-go@v5,",
        "      run: npm ci",
        "    ]",
        "  next_line_seq:",
        "    steps:",
        "      [{ uses: actions/setup-ruby@v1, run: npm ci }]",
      ].join("\n"),
      "render.yaml": [
        "services:",
        "  - {",
        '      name: "app',
        '        #1",',
        "      buildCommand: npm ci",
        "    }",
        "  -",
        "    {",
        "   type: web, buildCommand: npm ci",
        "    }",
      ].join("\n"),
    });
    const fail = checkActionPins(failDir);
    assert.equal(fail.ok, false);
    assert.equal(fail.unpinnedUses.length, 8);
    assert.equal(fail.unsafeNpmCi.length, 22);
    const joined = fail.messages.join("\n");
    for (const line of [8, 17, 27, 34, 38, 42, 66, 71]) {
      assert.match(joined, new RegExp(`\\.github/workflows/ci\\.yml:${line}:`));
    }
    for (const line of [9, 18, 28, 35, 43, 47, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 67, 71]) {
      assert.match(joined, new RegExp(`\\.github/workflows/ci\\.yml:${line}:`));
    }
    assert.match(joined, /render\.yaml:5:/);
    assert.match(joined, /render\.yaml:9:/);
  });

  it("kills deliberate single-branch breakages in isolated copies of check-action-pins.mjs", async () => {
    const source = fs.readFileSync(scriptPath, "utf8").replaceAll("\r\n", "\n");
    const validUses = `      - uses: actions/checkout@${VALID_SHA} # v4.4.0`;
    const wfBad = makeRepo({
      ".github/workflows/ci.yml": ["jobs:", "  v:", "    steps:", validUses, "      - run: npm ci"].join("\n"),
    });
    const renderBad = makeRepo({
      ".github/workflows/ci.yml": ["jobs:", "  v:", "    steps:", validUses].join("\n"),
      "render.yaml": "services:\n  - type: web\n    buildCommand: npm ci --include=dev\n",
    });
    const dockerBad = makeRepo({
      ".github/workflows/ci.yml": ["jobs:", "  v:", "    steps:", validUses].join("\n"),
      Dockerfile: "FROM node:22\nRUN npm ci --omit=dev\n",
    });
    const pipeBad = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  v:",
        "    steps:",
        validUses,
        "      - run: npm ci | grep --ignore-scripts",
      ].join("\n"),
    });
    const falseFlagBad = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  v:",
        "    steps:",
        validUses,
        "      - run: npm ci --ignore-scripts false",
      ].join("\n"),
    });
    const usesBad = makeRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  v:",
        "    steps:",
        "      - uses: actions/checkout@v4 # v4.4.0",
      ].join("\n"),
    });

    const mutants = [
      {
        name: "disable unsafeNpmCi recording",
        from: "    if (!hasIgnoreScripts) {",
        to: "    if (false) {",
        dir: wfBad,
      },
      {
        name: "disable render.yaml check",
        from: "  checkRenderYaml(rootDir, state);",
        to: "  // disabled",
        dir: renderBad,
      },
      {
        name: "disable Dockerfile check",
        from: "  checkDockerfile(rootDir, state);",
        to: "  // disabled",
        dir: dockerBad,
      },
      {
        name: "disable shell pipe separator",
        from: '    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {\n      flush();\n      i += 1;\n      continue;\n    }',
        to: '    if (ch === ";" || ch === "(" || ch === ")") {\n      flush();\n      i += 1;\n      continue;\n    }\n    if (ch === "|" || ch === "&") {\n      i += 1;\n      continue;\n    }',
        dir: pipeBad,
      },
      {
        name: "disable --ignore-scripts false negation",
        from: '      if (nextVal === "false") {',
        to: "      if (false) {",
        dir: falseFlagBad,
      },
      {
        name: "disable uses: 40-hex SHA check",
        from: "  return ACTION_PIN.test(ref) && VERSION_TAG.test(comment);",
        to: "  return VERSION_TAG.test(comment);",
        dir: usesBad,
      },
    ];

    let seq = 0;
    for (const m of mutants) {
      assert.equal(checkActionPins(m.dir).ok, false, `baseline must reject fixture for ${m.name}`);
      const parts = source.split(m.from);
      assert.equal(parts.length, 2, `anchor for "${m.name}" must appear exactly once`);
      const mutatedPath = path.join(tempRoot, `mutated-${++seq}.mjs`);
      fs.writeFileSync(mutatedPath, source.replace(m.from, m.to), "utf8");
      const mod = await import(pathToFileURL(mutatedPath).href);
      assert.equal(
        mod.checkActionPins(m.dir).ok,
        true,
        `expected mutation "${m.name}" to flip bad fixture to ok=true (proving guard is load-bearing)`,
      );
    }
  });
});
