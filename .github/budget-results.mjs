// Holds .github/budget-results.json — the list of every budget and how CI saves
// its figure — to the repository it describes: the budgets files, the Nx
// targets that measure them, the justfile recipes that reach those targets,
// and the workflows that run, upload and collect them. Every disagreement is
// returned as one sentence naming the fix; an empty list is a pass.
import { readdirSync, readFileSync } from "node:fs";
import { join, normalize, posix, sep } from "node:path";
import { parse } from "yaml";

export const LIST = ".github/budget-results.json";
export const COLLECTOR = "budget-results";
export const COLLECTOR_ACTION = "nickderobertis/onebudgetspec-github-action";
export const HISTORY_WORKFLOW = ".github/workflows/budget-history.yml";
const CI = ".github/workflows/ci.yml";
const REQUIRED = "required";
const ARTIFACT_PREFIX = "budget-check-results-";
const PERMISSIONS = {
  contents: "read",
  actions: "read",
  "pull-requests": "write",
};
const PR_CONDITION = "always() && github.event_name == 'pull_request'";
// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, matched literally in workflow text; it is not a JavaScript template.
const PUSHED_COMMIT = "${{ github.sha }}";
// What a repository walk never descends into: build and install trees, and the
// directory names the action itself never reads a production budget from.
const SKIPPED = new Set([
  ".git",
  ".dev",
  ".nx",
  ".venv",
  "node_modules",
  "target",
  "dist",
  "fixture",
  "fixtures",
  "__fixtures__",
  "testdata",
  "conformance",
]);
const BUDGET_TARGETS = new Set(["budgets", "budgets-host", "budgets-release"]);

function walk(root, dir = "") {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(
    (entry) => {
      if (SKIPPED.has(entry.name)) return [];
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      return entry.isDirectory() ? walk(root, path) : [path];
    },
  );
}

const read = (root, path) => readFileSync(join(root, path), "utf8");
const toPosix = (path) => normalize(path).split(sep).join(posix.sep);
const isAlways = (condition) =>
  typeof condition === "string" &&
  /^(\$\{\{\s*)?always\(\)(\s*\}\})?$/.test(condition.trim());
const needsOf = (job) =>
  job?.needs === undefined ? [] : [job.needs].flat().map(String);

// Every recipe's dependencies and body, so a step's `just <recipe>` can be
// followed to the Nx target it reaches.
export function justRecipes(text) {
  const recipes = {};
  let current;
  for (const line of text.split("\n")) {
    const header = /^@?([A-Za-z_][\w-]*)(?:\s[^:]*)?:(?!=)(.*)$/.exec(line);
    if (header && !line.includes(":=")) {
      const deps = [...header[2].matchAll(/\(?\s*([A-Za-z_][\w-]*)/g)].map(
        (match) => match[1],
      );
      current = recipes[header[1]] = { deps, body: "" };
    } else if (current && /^\s+\S/.test(line)) current.body += `${line}\n`;
    else if (line.trim() && !line.startsWith("#")) current = undefined;
  }
  return recipes;
}

function reachedText(recipes, name, seen = new Set()) {
  if (seen.has(name) || !recipes[name]) return "";
  seen.add(name);
  return (
    recipes[name].body +
    recipes[name].deps.map((dep) => reachedText(recipes, dep, seen)).join("")
  );
}

// The report path a command saves to, resolved against the repository root.
function savedReport(command, cwd) {
  const match = /--save-results(?:=|\s+)(\S+)/.exec(command);
  return match ? toPosix(posix.join(cwd ?? ".", match[1])) : undefined;
}

function covers(path, report) {
  const clean = toPosix(path.replace(/^\{workspaceRoot\}\/?/, ""));
  return clean === report || report.startsWith(`${clean.replace(/\/$/, "")}/`);
}

// Glob as actions/download-artifact reads `pattern`: `*` and `?` only.
function globMatches(pattern, name) {
  const source = pattern
    .split("")
    .map((c) =>
      c === "*"
        ? ".*"
        : c === "?"
          ? "."
          : c.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`).test(name);
}

function collectorProblems(where, job, uploads) {
  const problems = [];
  const permissions = job?.permissions ?? {};
  const keys = Object.keys(permissions).sort();
  if (
    keys.join() !== Object.keys(PERMISSIONS).sort().join() ||
    keys.some((key) => permissions[key] !== PERMISSIONS[key])
  )
    problems.push(
      `${where} must hold exactly contents: read, actions: read and pull-requests: write — it holds ${JSON.stringify(permissions)}`,
    );
  const steps = job?.steps ?? [];
  if (steps.some((step) => step.run !== undefined))
    problems.push(
      `${where} runs a command of its own, but it is collect-only and runs no budget — remove the run: step`,
    );
  const actions = steps.filter((step) =>
    String(step.uses ?? "").startsWith(`${COLLECTOR_ACTION}@`),
  );
  if (actions.length !== 1) {
    problems.push(`${where} must run ${COLLECTOR_ACTION} exactly once`);
    return problems;
  }
  const inputs = actions[0].with ?? {};
  if (String(inputs["collect-only"]) !== "true")
    problems.push(
      `${where} must set collect-only: true, or it runs every budget command again`,
    );
  const pattern = String(inputs["saved-results-artifacts"] ?? "");
  for (const name of uploads)
    if (!pattern || !globMatches(pattern, name))
      problems.push(
        `${where}'s saved-results-artifacts (${JSON.stringify(pattern)}) does not read the upload ${name} — widen the pattern`,
      );
  return problems;
}

export function budgetResultsProblems(root = ".") {
  const problems = [];
  const list = JSON.parse(read(root, LIST));
  const measurements = list.measurements ?? {};
  const listed = list.budgets ?? {};
  const files = walk(root);

  // 1. Every budgets file and budget is listed, and nothing else is.
  const budgetFiles = files.filter(
    (path) => posix.basename(path) === "budgets.yaml",
  );
  for (const file of budgetFiles) {
    if (!listed[file]) {
      problems.push(
        `${file} is a budgets file ${LIST} does not list — add its budgets, each with its measurement or the reason CI does not measure it`,
      );
      continue;
    }
    const ids = (parse(read(root, file))?.budgets ?? []).map((b) => b.id);
    for (const id of ids)
      if (!listed[file][id])
        problems.push(
          `${file} holds ${id}, which ${LIST} does not list — add it with its measurement or notMeasured reason`,
        );
    for (const id of Object.keys(listed[file]))
      if (!ids.includes(id))
        problems.push(
          `${LIST} lists ${id} in ${file}, which holds no such budget — remove it`,
        );
  }
  for (const file of Object.keys(listed))
    if (!budgetFiles.includes(file))
      problems.push(
        `${LIST} lists ${file}, which is no budgets file here — remove it`,
      );
  for (const [file, budgets] of Object.entries(listed))
    for (const [id, entry] of Object.entries(budgets)) {
      if (entry.measurement !== undefined) {
        if (!measurements[entry.measurement])
          problems.push(
            `${file}'s ${id} names the measurement ${entry.measurement}, which ${LIST} does not define`,
          );
      } else if (
        typeof entry.notMeasured !== "string" ||
        !entry.notMeasured.trim()
      )
        problems.push(
          `${file}'s ${id} names neither a measurement nor the reason CI does not measure it (notMeasured)`,
        );
    }

  // 2. Every Nx target that measures budgets is a listed measurement, and saves
  //    its report where the list says, named in its outputs when Nx caches it.
  const nx = JSON.parse(read(root, "nx.json"));
  const targets = {};
  for (const path of files.filter(
    (p) => posix.basename(p) === "project.json",
  )) {
    const project = JSON.parse(read(root, path));
    for (const [name, target] of Object.entries(project.targets ?? {}))
      targets[`${project.name}:${name}`] = { name, target, path };
  }
  for (const [key, { name, target }] of Object.entries(targets)) {
    const command = String(target.command ?? target.options?.command ?? "");
    const measures =
      BUDGET_TARGETS.has(name) ||
      /onebudgetspec(\.js)?\s+check\b|check-budgets\.mjs/.test(command);
    if (measures && target.executor !== "nx:noop" && !measurements[key])
      problems.push(
        `the Nx target ${key} measures budgets, but ${LIST} lists no measurement for it — add one with its report and job`,
      );
  }
  const recipes = justRecipes(read(root, "justfile"));
  for (const line of read(root, "justfile").split("\n"))
    if (/onebudgetspec\s+check\b/.test(line) && !/--save-results/.test(line))
      problems.push(
        `justfile runs \`${line.trim()}\` without --save-results — save its report so CI can upload it`,
      );

  const jobsByName = {};
  const workflowFiles = files.filter((p) =>
    /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p),
  );
  const workflows = Object.fromEntries(
    workflowFiles.map((p) => [p, parse(read(root, p))]),
  );
  for (const [file, workflow] of Object.entries(workflows))
    for (const [name, job] of Object.entries(workflow?.jobs ?? {}))
      jobsByName[name] = [...(jobsByName[name] ?? []), { file, job }];

  const uploads = new Set();
  for (const [key, entry] of Object.entries(measurements)) {
    const found = targets[key];
    if (!found) {
      problems.push(
        `${LIST} lists the measurement ${key}, which is no Nx target here`,
      );
      continue;
    }
    const { name, target } = found;
    const command = String(target.command ?? target.options?.command ?? "");
    const saved = savedReport(command, target.options?.cwd);
    if (saved !== entry.report)
      problems.push(
        `${key}'s command \`${command}\` does not save its report to ${entry.report} — give it --save-results with that path`,
      );
    if (
      /check-budgets\.mjs/.test(command) &&
      !/saveResults:\s*values\["save-results"\]/.test(
        read(root, ".github/check-budgets.mjs"),
      )
    )
      problems.push(
        ".github/check-budgets.mjs no longer passes --save-results to the SDK's check — its report is never saved",
      );
    const defaults = nx.targetDefaults?.[name] ?? {};
    const cached = target.cache ?? defaults.cache ?? false;
    const outputs = target.outputs ?? defaults.outputs ?? [];
    if (cached && !outputs.some((output) => covers(output, entry.report)))
      problems.push(
        `Nx caches ${key}, but its outputs do not name ${entry.report}, so a cached run restores no report — add "{workspaceRoot}/${entry.report}" to its outputs`,
      );

    // 3. The job runs it, and uploads the report after, also after a failure.
    const owners = (jobsByName[entry.job] ?? []).filter(
      ({ file }) => file === CI,
    );
    if (owners.length !== 1) {
      problems.push(`${key}'s job ${entry.job} is no job of ${CI}`);
      continue;
    }
    const steps = owners[0].job.steps ?? [];
    const runs = steps.map((step) => String(step.run ?? "").trim());
    let lastMeasuring = -1;
    for (const step of entry.steps ?? []) {
      const at = runs.indexOf(step);
      const recipe = /^just\s+([\w-]+)$/.exec(step)?.[1];
      if (at < 0)
        problems.push(
          `${CI}'s ${entry.job} job has no step running \`${step}\`, which ${LIST} says measures ${key}`,
        );
      else lastMeasuring = Math.max(lastMeasuring, at);
      const reached = recipe ? reachedText(recipes, recipe) : "";
      if (!new RegExp(`-t\\b[^\\n]*\\s${name}(\\s|$)`).test(reached))
        problems.push(
          `\`${step}\` does not reach the Nx target ${name} through the justfile`,
        );
    }
    const artifact = `${ARTIFACT_PREFIX}${entry.job}`;
    uploads.add(artifact);
    const upload = steps.findIndex(
      (step) =>
        String(step.uses ?? "").startsWith("actions/upload-artifact@") &&
        step.with?.name === artifact,
    );
    if (upload < 0) {
      problems.push(
        `${CI}'s ${entry.job} job never uploads ${entry.report} as ${artifact} — add an actions/upload-artifact step with if: always()`,
      );
      continue;
    }
    const step = steps[upload];
    if (!isAlways(step.if))
      problems.push(
        `${CI}'s ${entry.job} upload of ${artifact} is skipped after a failure (if: ${step.if ?? "none"}) — give it if: always()`,
      );
    if (upload < lastMeasuring)
      problems.push(
        `${CI}'s ${entry.job} uploads ${artifact} before it measures ${key} — move the upload after`,
      );
    const paths = String(step.with?.path ?? "")
      .split("\n")
      .map((p) => p.trim())
      .filter(Boolean);
    if (!paths.some((path) => covers(path, entry.report)))
      problems.push(
        `${CI}'s ${entry.job} upload of ${artifact} does not hold ${entry.report} — add it to path`,
      );
  }

  // 4. The collector: after `gate` on every pull request, alone on every push
  //    to main in a group of its own, collect-only, and waited on by nothing.
  const ci = workflows[CI];
  const prJob = ci?.jobs?.[COLLECTOR];
  if (!prJob)
    problems.push(
      `${CI} has no ${COLLECTOR} job collecting the pull request's reports`,
    );
  else {
    const where = `${CI}'s ${COLLECTOR} job`;
    for (const job of new Set(Object.values(measurements).map((m) => m.job)))
      if (!needsOf(prJob).includes(job))
        problems.push(
          `${where} does not need ${job}, so it can run before ${job}'s reports are uploaded`,
        );
    if (String(prJob.if ?? "").trim() !== PR_CONDITION)
      problems.push(
        `${where} must run on every pull request whatever its predecessors did: if: ${PR_CONDITION}`,
      );
    if (
      !ci.on?.pull_request ||
      ci.on.pull_request.paths ||
      ci.on.pull_request["paths-ignore"]
    )
      problems.push(
        `${CI} must run on every pull_request, with no path filter`,
      );
    problems.push(...collectorProblems(where, prJob, uploads));
  }
  const history = workflows[HISTORY_WORKFLOW];
  const pushJob = history?.jobs?.[COLLECTOR];
  if (!pushJob)
    problems.push(
      `${HISTORY_WORKFLOW} has no ${COLLECTOR} job saving each push to main`,
    );
  else {
    const where = `${HISTORY_WORKFLOW}'s ${COLLECTOR} job`;
    const events = Object.keys(history.on ?? {});
    const branches = history.on?.push?.branches ?? [];
    if (events.join() !== "push" || branches.join() !== "main")
      problems.push(`${HISTORY_WORKFLOW} must run on push to main alone`);
    for (const [level, concurrency] of [
      ["workflow", history.concurrency],
      ["job", pushJob.concurrency],
    ])
      if (
        !String(concurrency?.group ?? "").includes(PUSHED_COMMIT) ||
        concurrency?.["cancel-in-progress"] !== false
      )
        problems.push(
          `${HISTORY_WORKFLOW}'s ${level} concurrency must be one group per pushed commit (${PUSHED_COMMIT}) with cancel-in-progress: false, or a later push cancels or replaces it`,
        );
    if (needsOf(pushJob).length)
      problems.push(
        `${where} needs other jobs; a push's figures are the merged pull request's, so it needs none`,
      );
    if (Object.keys(history.jobs).length !== 1)
      problems.push(`${HISTORY_WORKFLOW} must hold the ${COLLECTOR} job alone`);
    problems.push(...collectorProblems(where, pushJob, uploads));
  }
  for (const [file, workflow] of Object.entries(workflows))
    for (const [name, job] of Object.entries(workflow?.jobs ?? {}))
      if (needsOf(job).includes(COLLECTOR))
        problems.push(
          `${file}'s ${name} job waits for ${COLLECTOR}${name === REQUIRED ? ", the check main requires" : ""}; no check may wait for a collect-only job — remove it from needs`,
        );
  return problems;
}
