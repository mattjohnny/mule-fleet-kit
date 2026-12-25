import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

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
});
