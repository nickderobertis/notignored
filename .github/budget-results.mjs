// Holds .github/budget-results.json — the list of every budget and how CI saves
// its figure — to the repository it describes: the budgets files, the Nx
// targets that measure them, the justfile recipes that reach those targets,
// and the workflows that run, upload and collect them. Every disagreement is
// returned as one sentence naming the fix; an empty list is a pass.
import { readdirSync, readFileSync } from "node:fs";
import { join, normalize, posix, sep } from "node:path";
import { parse, YAMLParseError } from "yaml";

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
// What a repository walk never descends into: build, install and cache trees,
// which hold no source. Every other budgets.yaml must be listed, fixtures'
// included — stricter than any collector's discovery, so its exclusions need
// no copy here.
const SKIPPED = new Set([
  ".git",
  ".dev",
  ".nx",
  ".venv",
  "node_modules",
  "target",
  "dist",
]);
const BUDGET_TARGETS = new Set(["budgets", "budgets-host", "budgets-release"]);

// Every file this check reads is parsed, then held to the shape it relies on
// before a field is read; a file of another shape is one problem naming it,
// never an incidental TypeError.
class ShapeError extends Error {}
const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
function mapping(value, where) {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new ShapeError(`${where} must be a mapping`);
  return value;
}
// A mapping that must be present, as each entry of a mapping or list is.
function present(value, where) {
  if (!isRecord(value)) throw new ShapeError(`${where} must be a mapping`);
  return value;
}
function sequence(value, where, each = () => {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ShapeError(`${where} must be a list`);
  for (const [at, item] of value.entries()) each(item, `${where}[${at}]`);
  return value;
}
function word(value, where) {
  if (typeof value !== "string" || !value.trim())
    throw new ShapeError(`${where} must be a non-empty string`);
  return value;
}
const optionalWord = (value, where) =>
  value === undefined ? undefined : word(value, where);
const words = (value, where) => sequence(value, where, word);

function loadList(root) {
  const list = mapping(JSON.parse(read(root, LIST)), LIST);
  const measurements = mapping(list.measurements, `${LIST} measurements`);
  for (const [key, entry] of Object.entries(measurements)) {
    const where = `${LIST} measurement ${key}`;
    present(entry, where);
    word(entry.report, `${where} report`);
    word(entry.job, `${where} job`);
    if (!words(entry.steps, `${where} steps`).length)
      throw new ShapeError(
        `${where} steps must name at least one job step reaching it`,
      );
  }
  const budgets = mapping(list.budgets, `${LIST} budgets`);
  for (const [file, entries] of Object.entries(budgets))
    for (const [id, entry] of Object.entries(
      present(entries, `${LIST} ${file}`),
    )) {
      const where = `${LIST} ${file} ${id}`;
      present(entry, where);
      optionalWord(entry.measurement, `${where} measurement`);
      optionalWord(entry.notMeasured, `${where} notMeasured`);
    }
  return { measurements, budgets };
}

function loadBudgets(root, file) {
  const document = mapping(parse(read(root, file)), file);
  return sequence(document.budgets, `${file} budgets`, (budget, where) => {
    present(budget, where);
    word(budget.id, `${where} id`);
    words(budget.labels, `${where} labels`);
  });
}

function loadTarget(target, where) {
  present(target, where);
  if (target.command !== undefined && typeof target.command !== "string")
    throw new ShapeError(`${where} command must be a string`);
  const options = mapping(target.options, `${where} options`);
  if (options.command !== undefined && typeof options.command !== "string")
    throw new ShapeError(`${where} options.command must be a string`);
  optionalWord(options.cwd, `${where} options.cwd`);
  if (target.cache !== undefined && typeof target.cache !== "boolean")
    throw new ShapeError(`${where} cache must be a boolean`);
  words(target.outputs, `${where} outputs`);
  return target;
}

function loadWorkflow(root, file) {
  const workflow = mapping(parse(read(root, file)), file);
  for (const [name, job] of Object.entries(
    mapping(workflow.jobs, `${file} jobs`),
  )) {
    const where = `${file} job ${name}`;
    present(job, where);
    if (typeof job.needs !== "string") words(job.needs, `${where} needs`);
    condition(job.if, `${where} if`);
    for (const [key, value] of Object.entries(
      mapping(job.permissions, `${where} permissions`),
    ))
      word(value, `${where} permissions.${key}`);
    concurrency(job.concurrency, `${where} concurrency`);
    sequence(job.steps, `${where} steps`, (step, at) => {
      present(step, at);
      for (const key of ["uses", "run", "name"])
        optionalWord(step[key], `${at} ${key}`);
      condition(step.if, `${at} if`);
      for (const [key, value] of Object.entries(
        mapping(step.with, `${at} with`),
      ))
        if (!["string", "boolean", "number"].includes(typeof value))
          throw new ShapeError(`${at} with.${key} must be a scalar`);
    });
  }
  concurrency(workflow.concurrency, `${file} concurrency`);
  workflow[TRIGGERS] = triggers(workflow.on, `${file} on`);
  return workflow;
}

// A workflow's `on:` as one mapping of event to its settings: GitHub takes an
// event name, a list of them, or a mapping whose values are empty or settings
// (a list, for `schedule`). Each filter it holds is a list of strings.
const TRIGGERS = Symbol("triggers");
const FILTERS = [
  "branches",
  "branches-ignore",
  "tags",
  "tags-ignore",
  "paths",
  "paths-ignore",
  "types",
  "workflows",
];
function triggers(value, where) {
  if (typeof value === "string") return { [word(value, where)]: {} };
  if (Array.isArray(value))
    return Object.fromEntries(words(value, where).map((event) => [event, {}]));
  const events = {};
  for (const [event, settings] of Object.entries(present(value, where))) {
    const at = `${where}.${event}`;
    if (event === "schedule") {
      sequence(settings, at, present);
      events[event] = {};
      continue;
    }
    events[event] = mapping(settings, at);
    for (const filter of FILTERS)
      words(events[event][filter], `${at}.${filter}`);
  }
  return events;
}

// GitHub reads an `if:` as an expression string, or a bare boolean.
function condition(value, where) {
  if (value !== undefined && !["string", "boolean"].includes(typeof value))
    throw new ShapeError(`${where} must be a string or a boolean`);
}

// A concurrency is a group name, or a mapping of a string group and a boolean
// or expression cancel-in-progress.
function concurrency(value, where) {
  if (value === undefined || typeof value === "string") return;
  const settings = present(value, where);
  optionalWord(settings.group, `${where} group`);
  const cancel = settings["cancel-in-progress"];
  if (cancel !== undefined && !["string", "boolean"].includes(typeof cancel))
    throw new ShapeError(
      `${where} cancel-in-progress must be a boolean or an expression`,
    );
}

// The budgets files a measuring command reads, resolved against the
// repository root, and the labels it keeps (`--label`, none when unfiltered).
function measuredSelection(root, command, cwd) {
  const base = cwd ?? ".";
  const script = /\S*check-budgets\.mjs/.exec(command)?.[0];
  const paths = script
    ? [
        ...(
          /paths:\s*\[([^\]]*)\]/.exec(read(root, toPosix(script)))?.[1] ?? ""
        ).matchAll(/"([^"]+)"/g),
      ].map((match) => match[1])
    : command
        .split(/\s+/)
        .filter((token) => posix.basename(token) === "budgets.yaml")
        .map((token) => toPosix(posix.join(base, token)));
  const labels = [...command.matchAll(/--label(?:=|\s+)(\S+)/g)].map(
    (match) => match[1],
  );
  return { files: paths, labels };
}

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
  try {
    return wiringProblems(root);
  } catch (error) {
    if (
      error instanceof ShapeError ||
      error instanceof SyntaxError ||
      error instanceof YAMLParseError
    )
      return [`${error.message} — fix that file's shape`];
    throw error;
  }
}

function wiringProblems(root) {
  const problems = [];
  const { measurements, budgets: listed } = loadList(root);
  const files = walk(root);
  const registered = {};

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
    registered[file] = loadBudgets(root, file);
    const ids = registered[file].map((budget) => budget.id);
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
  const nx = mapping(JSON.parse(read(root, "nx.json")), "nx.json");
  const targetDefaults = mapping(nx.targetDefaults, "nx.json targetDefaults");
  for (const [name, defaults] of Object.entries(targetDefaults))
    loadTarget(defaults, `nx.json targetDefaults ${name}`);
  const targets = {};
  for (const path of files.filter(
    (p) => posix.basename(p) === "project.json",
  )) {
    const project = mapping(JSON.parse(read(root, path)), path);
    word(project.name, `${path} name`);
    for (const [name, target] of Object.entries(
      mapping(project.targets, `${path} targets`),
    ))
      targets[`${project.name}:${name}`] = {
        name,
        target: loadTarget(target, `${path} target ${name}`),
        path,
      };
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
    workflowFiles.map((p) => [p, loadWorkflow(root, p)]),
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
    // The list's budgets for this measurement are exactly those its command
    // selects: in a file it reads, carrying a label it keeps.
    const selection = measuredSelection(root, command, target.options?.cwd);
    const selects = (file, budget) =>
      selection.files.includes(file) &&
      (!selection.labels.length ||
        (budget.labels ?? []).some((label) =>
          selection.labels.includes(label),
        ));
    for (const [file, budgets] of Object.entries(registered))
      for (const budget of budgets) {
        const named = listed[file]?.[budget.id]?.measurement;
        if (named === key && !selects(file, budget))
          problems.push(
            `${LIST} says ${key} measures ${file}'s ${budget.id}, but its command does not select it — name the measurement that does`,
          );
        else if (named !== key && selects(file, budget))
          problems.push(
            `${key} measures ${file}'s ${budget.id}, but ${LIST} names ${named ?? "no measurement"} for it — name ${key}`,
          );
      }
    const defaults = targetDefaults[name] ?? {};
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
    const pullRequest = ci[TRIGGERS].pull_request;
    if (!pullRequest || pullRequest.paths || pullRequest["paths-ignore"])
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
    const on = history[TRIGGERS];
    const events = Object.keys(on);
    const branches = on.push?.branches ?? [];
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
