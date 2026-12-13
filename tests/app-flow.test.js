"use strict";
/* End-to-end logic test of the shipped page script with a minimal DOM stub:
   fresh PIN setup, encrypted storage, lock/unlock, wrong-PIN throttle
   counters, and v1.0 plaintext -> encrypted migration + v1.2 two-stage flow.
   Run: node tests/app-flow.test.js */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const nodeCrypto = require("crypto");
const assert = require("assert");

const html = fs.readFileSync(
  path.join(__dirname, "..", "app", "src", "main", "assets", "index.html"), "utf8");
/* All inline scripts in order (boot watchdog + main app script). */
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1]).join("\n;\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeElement() {
  const el = {
    children: [], style: {}, dataset: {}, textContent: "", className: "",
    _innerHTML: "", disabled: false, value: "",
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      toggle(c, force) { if (force) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); }
    },
    appendChild(c) { this.children.push(c); return c; },
    set innerHTML(v) { this._innerHTML = v; if (v === "") this.children = []; },
    get innerHTML() { return this._innerHTML; },
    querySelectorAll() { return []; }
  };
  return el;
}

function boot(storage) {
  const elements = {};
  const document = {
    hidden: false,
    getElementById(id) { return elements[id] || (elements[id] = makeElement()); },
    createElement() { return makeElement(); },
    querySelectorAll() { return []; },
    addEventListener() {}
  };
  const localStorage = {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); },
    removeItem(k) { storage.delete(k); }
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    document, localStorage, navigator: {}, crypto: nodeCrypto.webcrypto,
    location: { reload() {} },
    TextEncoder, TextDecoder, btoa, atob, alert() {}
  };
  sandbox.window = sandbox;
  sandbox.scrollY = 0;
  sandbox.scrollTo = (x, y) => { sandbox.scrollY = y; };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox, { filename: "index.html-script.js" });
  return sandbox;
}

function enterPin(app, pin) {
  for (const d of pin) app.pinKey(d);
}

(async () => {
  /* --- Fresh install: set PIN, data encrypted, lock, unlock --- */
  let storage = new Map();
  let app = boot(storage);
  assert.strictEqual(app.pinMode, "setup1");
  assert.strictEqual(storage.size, 0, "nothing stored before PIN is set");
  enterPin(app, "12345678");
  await sleep(300);
  assert.strictEqual(app.pinMode, "setup2");
  enterPin(app, "12345678");
  await sleep(3000);
  assert.strictEqual(app.unlocked, true, "unlocked after PIN setup");
  assert.strictEqual(app.S.subjects.length, 11, "11 subjects seeded");
  const theory = app.S.subjects.filter((s) => s.type === "Theory");
  assert.strictEqual(theory.length, 6);
  assert.strictEqual(theory[0].items.filter((i) => i.kind === "module").length, 5);
  assert.strictEqual(app.S.subjects.filter((s) => s.type === "Lab").length, 3);
  const vaultBlob = storage.get("submissionTracker.v2");
  assert(vaultBlob, "vault stored");
  assert(!vaultBlob.includes("Computer Networks"), "no plaintext subject names at rest");
  assert(!vaultBlob.includes("12345678"), "PIN not at rest");
  assert(!storage.has("submissionTracker.v1"));

  /* two-stage flow: Completed by me -> Submitted to faculty */
  const cn = theory[0];
  const aba = cn.items.find((i) => i.kind === "aba");
  assert.strictEqual(aba.completed, false);
  assert.strictEqual(aba.submitted, false);
  app.openSubject(cn.id);
  let detailHtml = app.document.getElementById("view").innerHTML;
  assert(detailHtml.includes("Completed by me"), "stage 1 label rendered");
  assert(detailHtml.includes("Submitted to faculty"), "stage 2 label rendered");
  app.toggleStage(aba.id, "completed");
  assert.strictEqual(aba.completed, true);
  assert.strictEqual(aba.completedAt, app.todayStr(), "completion date recorded");
  assert.strictEqual(aba.submitted, false);
  app.go("dashboard");
  let dashHtml = app.document.getElementById("view").innerHTML;
  assert(dashHtml.includes("Management and Engineering Economics"),
    "home is a subject list");
  assert(dashHtml.includes("0/10 done"), "completed-not-submitted is not counted done");
  assert(!dashHtml.includes("Next actions"), "no next-actions queue on home");
  assert(!dashHtml.includes("Overall progress"), "no summary/hero block on home");
  app.openSubject(cn.id);
  app.toggleStage(aba.id, "submitted");
  assert.strictEqual(aba.submitted, true);
  assert.strictEqual(aba.submittedAt, app.todayStr(), "submission date recorded");
  assert.strictEqual(aba.status, "done");
  app.go("dashboard");
  dashHtml = app.document.getElementById("view").innerHTML;
  assert(dashHtml.includes("1/10 done"), "submitted item counts done on home subject row");
  /* uncompleting clears submission too; state persists encrypted */
  app.openSubject(cn.id);
  app.toggleStage(aba.id, "completed");
  assert.strictEqual(aba.completed, false);
  assert.strictEqual(aba.submitted, false);
  assert.strictEqual(aba.submittedAt, "");
  app.toggleStage(aba.id, "submitted"); /* submitted implies completed */
  assert.strictEqual(aba.completed, true);
  assert.strictEqual(aba.submitted, true);
  console.log("  ok - two-stage toggles, dates, dashboard need-to-submit");

  /* mutate + save, then lock: memory wiped */
  app.S.tasks.push({ id: app.uid(), title: "Secret task", subjectId: "", due: "", priority: "high", done: false });
  app.save();
  assert(!storage.get("submissionTracker.v2").includes("Secret task"));
  app.lockNow();
  assert.strictEqual(app.unlocked, false);
  assert.strictEqual(app.S, null, "state wiped from memory on lock");
  assert.strictEqual(app.masterKey, null, "key wiped on lock");

  /* wrong PIN: rejected, throttle counter persisted */
  enterPin(app, "00000000");
  await sleep(3000);
  assert.strictEqual(app.unlocked, false);
  const lock = JSON.parse(storage.get("submissionTracker.lock"));
  assert.strictEqual(lock.fails, 1);

  /* correct PIN unlocks, data intact, throttle reset */
  enterPin(app, "12345678");
  await sleep(3000);
  assert.strictEqual(app.unlocked, true);
  assert.strictEqual(app.S.tasks.length, 1);
  assert.strictEqual(app.S.tasks[0].title, "Secret task");
  assert(!storage.has("submissionTracker.lock"), "throttle reset after success");

  /* change PIN: old PIN stops working, new PIN works, data intact */
  app.document.getElementById("cpCur").value = "12345678";
  app.document.getElementById("cpNew").value = "87654321";
  app.document.getElementById("cpConf").value = "87654321";
  app.doChangePin();
  await sleep(300);
  app.lockNow();
  enterPin(app, "12345678");
  await sleep(3000);
  assert.strictEqual(app.unlocked, false, "old PIN rejected after change");
  enterPin(app, "87654321");
  await sleep(3000);
  assert.strictEqual(app.unlocked, true, "new PIN works");
  assert.strictEqual(app.S.tasks.length, 1, "data survived re-keying");
  console.log("  ok - fresh setup / encryption / lock / throttle / PIN change");

  /* --- Legacy v1.0 install: PIN + data migrate on first unlock --- */
  storage = new Map();
  const salt = "legacySalt123", pin = "13572468";
  const legacyHash = nodeCrypto.createHash("sha256").update(salt + ":" + pin).digest("hex");
  storage.set("submissionTracker.v1", JSON.stringify({
    pin: { salt, hash: legacyHash },
    subjects: [{ id: "a", name: "Automata Theory", type: "Theory", items: [
      { id: "b", kind: "aba", name: "ABA", status: "done", due: "", marks: "8", notes: "migrated note" }]}],
    tasks: [{ id: "t", title: "Old task", subjectId: "a", due: "", priority: "low", done: false }],
    customTypes: {}
  }));
  app = boot(storage);
  assert.strictEqual(app.pinMode, "unlock");
  enterPin(app, "99999999"); /* wrong legacy PIN: no migration */
  await sleep(1000);
  assert.strictEqual(app.unlocked, false);
  assert(storage.has("submissionTracker.v1"), "legacy data untouched after wrong PIN");
  enterPin(app, pin);
  await sleep(3000);
  assert.strictEqual(app.unlocked, true, "legacy PIN still unlocks after update");
  assert(!storage.has("submissionTracker.v1"), "plaintext legacy copy wiped");
  assert(storage.has("submissionTracker.v2"), "encrypted vault created");
  assert(!storage.get("submissionTracker.v2").includes("migrated note"));
  assert.strictEqual(app.S.subjects[0].items[0].notes, "migrated note");
  assert.strictEqual(app.S.subjects[0].items[0].completed, true,
    "legacy done migrates to Completed by me");
  assert.strictEqual(app.S.subjects[0].items[0].submitted, false,
    "legacy done does NOT assume Submitted to faculty");
  assert.strictEqual(app.S.tasks[0].title, "Old task");
  app.lockNow();
  enterPin(app, pin); /* same PIN now opens the vault */
  await sleep(3000);
  assert.strictEqual(app.unlocked, true);
  assert.strictEqual(app.S.subjects[0].name, "Automata Theory");
  console.log("  ok - v1.0 -> v1.1 migration keeps PIN and data, wipes plaintext");

  /* --- v1.2.1 startup hardening --- */
  /* Damaged-but-authenticated vault contents must not brick unlock
     (v1.2 said "Could not unlock" forever for shapes like these). */
  storage = new Map();
  app = boot(storage);
  const weird = { subjects: [
      { id: "a", name: "Computer Networks", type: "Theory", items: [
        { id: "i1", kind: "aba", name: "ABA", status: "done", due: "", marks: "", notes: "" },
        null] },
      { id: "b", name: "   ", type: "Lab", items: [] }],
    tasks: [{ id: "t", title: "Task", subjectId: "a", due: "", priority: "high", done: false }],
    customTypes: {} };
  storage.set("submissionTracker.v2",
    JSON.stringify(app.makeVault("12345678", weird, 100000).vault));
  app = boot(storage);
  enterPin(app, "12345678");
  await sleep(3000);
  assert.strictEqual(app.unlocked, true, "damaged vault data still unlocks (repaired)");
  assert.strictEqual(app.S.subjects[0].items[0].completed, true);
  assert.strictEqual(app.S.subjects[0].items[0].submitted, false);
  assert(app.document.getElementById("view").innerHTML.includes("Computer Networks"),
    "home subject list renders after repair");
  /* render error -> recoverable screen, not a blank app */
  const goodSubjects = app.S.subjects;
  app.S.subjects = [null];
  app.go("dashboard");
  const errHtml = app.document.getElementById("view").innerHTML;
  assert(errHtml.includes("Something went wrong"), "render error shows recovery screen");
  assert(errHtml.includes("Try again"), "recovery screen offers retry");
  app.S.subjects = goodSubjects;
  app.go("dashboard");
  assert(app.document.getElementById("view").innerHTML.includes("Computer Networks"),
    "retry recovers the dashboard");
  console.log("  ok - damaged vault repairs on unlock; render errors recover");

  /* Clock-shifted throttle timestamp must clamp to the 5-minute cap,
     not lock the keypad for a day. */
  storage = new Map();
  storage.set("submissionTracker.lock",
    JSON.stringify({ fails: 9, until: Date.now() + 86400000 }));
  app = boot(storage);
  assert(app.lockRemainingMs() <= 300000, "lockout clamped to 5 minutes");
  assert(app.lockRemainingMs() > 0, "lockout still applies");
  const clamped = JSON.parse(storage.get("submissionTracker.lock"));
  assert(clamped.until - Date.now() <= 300000, "clamp persisted");
  console.log("  ok - clock-shifted lockout clamped to 5-minute cap");

  /* Backgrounding clears a partially entered PIN, even mid-setup. */
  storage = new Map();
  app = boot(storage);
  assert.strictEqual(app.pinMode, "setup1");
  app.pinKey("1"); app.pinKey("2"); app.pinKey("3");
  assert.strictEqual(app.pinBuf, "123");
  app.__lock();
  assert.strictEqual(app.pinBuf, "", "partial PIN cleared on background");
  enterPin(app, "12345678");
  await sleep(300);
  assert.strictEqual(app.pinMode, "setup2");
  app.__lock();
  assert.strictEqual(app.pinMode, "setup1", "mid-setup background restarts setup");
  assert.strictEqual(app.pinFirst, "", "first PIN entry forgotten on background");
  console.log("  ok - backgrounding clears partial PIN entry");

  /* --- v1.3 UI: every screen renders, new controls work, names escaped --- */
  storage = new Map();
  app = boot(storage);
  app.S = app.sanitizeState({ subjects: [
      { id: "evil", name: "<script>alert(1)</script>", type: "Theory", items: [
        { id: "m1", kind: "module", name: "Module Test 1", status: "pending", due: app.todayStr(), marks: "", notes: "" },
        { id: "a1", kind: "aba", name: 'ABA "x"', status: "pending", due: "", marks: "", notes: "" }] }],
    tasks: [{ id: "t1", title: "<b>Task</b>", subjectId: "evil", due: app.todayStr(), priority: "high", done: false }],
    customTypes: {} });
  app.unlocked = true;
  for (const tabName of ["dashboard", "tasks", "settings"]) {
    app.go(tabName);
    const html = app.document.getElementById("view").innerHTML;
    assert(html.length > 100, tabName + " renders");
    assert(!html.includes("<script>alert"), tabName + " escapes subject name");
    assert(!html.includes("<b>Task</b>"), tabName + " escapes task title");
  }
  assert(app.document.getElementById("view").innerHTML.includes("v1.4.2"),
    "settings shows v1.4.2");
  app.openSubject("evil");
  let uiHtml = app.document.getElementById("view").innerHTML;
  assert(uiHtml.includes('aria-label="Module Test 1 status"'), "module segmented control rendered");
  assert(uiHtml.includes("sel-pending"), "pending segment selected");
  assert(uiHtml.includes("Tap when finished"), "stage hint rendered");
  app.setModuleStatus("m1", "attended");
  assert.strictEqual(app.S.subjects[0].items[0].status, "attended");
  assert(app.document.getElementById("toastRoot").innerHTML.includes("Attended"),
    "toast confirms module status");
  app.setModuleStatus("m1", "bogus");
  assert.strictEqual(app.S.subjects[0].items[0].status, "attended",
    "bogus module status ignored");
  app.go("tasks");
  uiHtml = app.document.getElementById("view").innerHTML;
  assert(uiHtml.includes("Today"), "task due label shows Today");
  assert(uiHtml.includes("pdot high"), "priority dot rendered");
  console.log("  ok - v1.3 UI screens render, controls work, names escaped");

  /* --- v1.4 home: subjects only, nothing else --- */
  storage = new Map();
  app = boot(storage);
  app.S = app.seed(); /* fresh: nothing ticked, no due dates */
  app.unlocked = true;
  app.go("dashboard");
  let homeHtml = app.document.getElementById("view").innerHTML;
  for (const name of ["Management and Engineering Economics", "Computer Networks",
      "Automata Theory", "Cryptography and Network Security", "Open Elective (E-Waste)",
      "Research Methodology &amp; Intellectual Property Rights",
      "Computer Networks Laboratory", "DevOps Laboratory", "Full Stack Development (FSD)",
      "Environmental Studies (EVS)", "NCC"])
    assert(homeHtml.includes(name), "home lists subject: " + name);
  for (const group of ["Theory", "Lab", "Zero-credit"])
    assert(homeHtml.includes(">" + group + "<"), "home groups by " + group);
  assert(homeHtml.includes("0/10 done"), "theory row minimal progress");
  assert(homeHtml.includes("Module tests 0/5"), "theory row module count");
  assert(homeHtml.includes("0/5 done"), "lab row minimal progress (3 submissions + 2 internals)");
  assert(homeHtml.includes("0/4 done"), "zero-credit rows: 3 internals + quiz");
  for (const banned of ["Overall progress", "Next actions", "Breakdown by type",
      "Recent activity", "Tasks today", "no due date", "Need to submit",
      "Add task", "Backup", "statgrid"])
    assert(!homeHtml.includes(banned), "home has no " + banned + " section");
  console.log("  ok - v1.4 home is subjects only on fresh seed");

  /* Partial data + escaping: rows update, names escaped, still subjects only */
  app.S = app.sanitizeState({ subjects: [
      { id: "cn", name: "Computer <Networks>", type: "Theory", items: [
        { id: "need1", kind: "aba", name: "ABA", status: "in-progress",
          completed: true, completedAt: "2026-01-01", submitted: false, submittedAt: "",
          due: "", marks: "", notes: "" },
        { id: "sub1", kind: "coursera", name: "Coursera", status: "done",
          completed: true, completedAt: "2026-01-01", submitted: true,
          submittedAt: app.todayStr(), due: "", marks: "", notes: "" },
        { id: "m1", kind: "module", name: "Module Test 1", status: "attended",
          due: "", marks: "", notes: "" }] },
      { id: "lab1", name: "DevOps Laboratory", type: "Lab", items: [
        { id: "r1", kind: "report", name: "Report Finalisation", status: "pending",
          due: "", marks: "", notes: "" }] }],
    tasks: [{ id: "tk1", title: "Revise notes", subjectId: "cn",
      due: app.todayStr(), priority: "high", done: false }],
    customTypes: {} });
  app.go("dashboard");
  homeHtml = app.document.getElementById("view").innerHTML;
  assert(!homeHtml.includes("<Networks>"), "subject name escaped on home");
  assert(homeHtml.includes("Computer &lt;Networks&gt;"), "escaped subject row present");
  assert(homeHtml.includes("2/3 done"), "submitted + attended count done");
  assert(homeHtml.includes("Module tests 1/1"), "module count updates");
  assert(homeHtml.includes("0/1 done"), "lab row progress");
  assert(!homeHtml.includes("Revise notes"), "tasks do not appear on home");
  assert(!homeHtml.includes("Recent activity"), "no recent activity on home");
  app.openSubject("cn"); /* tap target still opens the subject */
  assert(app.document.getElementById("view").innerHTML.includes("Completed by me"),
    "subject page keeps two-stage controls");
  console.log("  ok - v1.4 home partial data, escaping, tap opens subject");

  /* --- v1.4 internals + quiz: seed, marks editing, migration --- */
  storage = new Map();
  app = boot(storage);
  app.S = app.seed();
  app.unlocked = true;
  const seedTheory = app.S.subjects.filter((s) => s.type === "Theory");
  const seedLab = app.S.subjects.filter((s) => s.type === "Lab");
  const seedZero = app.S.subjects.filter((s) => s.type === "Zero-credit");
  assert(seedTheory.every((s) =>
    s.items.filter((i) => i.kind === "internal").length === 3), "theory: 3 internals each");
  assert(seedLab.every((s) =>
    s.items.filter((i) => i.kind === "internal").length === 2), "lab: 2 internals each");
  assert(seedZero.every((s) =>
    s.items.filter((i) => i.kind === "internal").length === 3
    && s.items.filter((i) => i.kind === "quiz").length === 1),
    "zero-credit: 3 internals + 1 quiz each");
  assert.strictEqual(app.S.schemaVersion, 2, "seed carries migration marker");
  /* lab subject page: marks field directly editable, no stage buttons */
  const labSub = seedLab[0];
  const internal1 = labSub.items.find((i) => i.name === "Internal 1");
  app.openSubject(labSub.id);
  let labHtml = app.document.getElementById("view").innerHTML;
  assert(labHtml.includes("Internal 1") && labHtml.includes("Internal 2"),
    "lab internals listed");
  assert(labHtml.includes('id="marks-' + internal1.id + '"'), "marks input on the card");
  assert(labHtml.includes("Save marks"), "save marks button on the card");
  assert(labHtml.includes('inputmode="decimal"'), "numeric-friendly marks keyboard");
  const internalCard = labHtml.slice(labHtml.indexOf("Internal 1"),
    labHtml.indexOf("Internal 2"));
  assert(!internalCard.includes("Completed by me"), "no stage buttons on internals");
  app.document.getElementById("marks-" + internal1.id).value = "18/20";
  app.saveMarks(internal1.id);
  assert.strictEqual(internal1.marks, "18/20", "marks saved");
  app.document.getElementById("marks-" + internal1.id).value = "19<script>alert(1)</script>";
  app.saveMarks(internal1.id);
  assert(!internal1.marks.includes("<"), "marks sanitised: " + internal1.marks);
  assert(!app.document.getElementById("view").innerHTML.includes("<script>alert"),
    "marks rendered escaped");
  app.document.getElementById("marks-" + internal1.id).value = "";
  app.saveMarks(internal1.id);
  assert.strictEqual(internal1.marks, "", "marks cleared");
  app.setModuleStatus(internal1.id, "attended");
  assert.strictEqual(internal1.status, "attended", "internal attended status");
  assert(app.itemFullyDone(internal1), "attended internal counts toward progress");
  /* zero-credit quiz marks */
  const evs = seedZero[0];
  const quiz = evs.items.find((i) => i.kind === "quiz");
  app.openSubject(evs.id);
  const evsHtml = app.document.getElementById("view").innerHTML;
  assert(evsHtml.includes("Quiz") && evsHtml.includes('id="marks-' + quiz.id + '"'),
    "quiz with marks field on zero-credit subject");
  app.document.getElementById("marks-" + quiz.id).value = "9/10";
  app.saveMarks(quiz.id);
  assert.strictEqual(quiz.marks, "9/10", "quiz marks saved");
  console.log("  ok - v1.4 internals/quiz seed counts + marks edit/clear/escape");

  /* Existing (pre-v1.4) data gains internals once, via unlock migration */
  const oldState = app.sanitizeState({ subjects: [
      { id: "t", name: "Automata Theory", type: "Theory", items: [
        { id: "a", kind: "aba", name: "ABA", status: "pending", due: "", marks: "", notes: "" }] },
      { id: "l", name: "DevOps Laboratory", type: "Lab", items: [] },
      { id: "z", name: "NCC", type: "Zero-credit", items: [] }],
    tasks: [], customTypes: {} });
  assert.strictEqual(app.applyMigrations(oldState), true);
  assert.strictEqual(oldState.subjects[0].items.filter((i) => i.kind === "internal").length, 3);
  assert.strictEqual(oldState.subjects[1].items.filter((i) => i.kind === "internal").length, 2);
  assert.strictEqual(oldState.subjects[2].items.map((i) => i.name).join(","),
    "Internal 1,Internal 2,Internal 3,Quiz");
  assert.strictEqual(app.applyMigrations(oldState), false, "migration runs once only");
  /* old plaintext backup restore also gains internals + quiz */
  app.S = app.seed();
  app.document.getElementById("impText").value = JSON.stringify({ subjects: [
      { id: "l", name: "Full Stack Development (FSD)", type: "Lab", items: [
        { id: "p", kind: "project", name: "Open-Ended Project", status: "pending",
          due: "", marks: "", notes: "" }] },
      { id: "z", name: "Environmental Studies (EVS)", type: "Zero-credit", items: [] }],
    tasks: [], customTypes: {} });
  app.document.getElementById("impPin").value = "";
  app.doImport();
  assert.strictEqual(typeof app.confirmCb, "function", "restore asks for confirmation");
  app.confirmCb();
  const restoredLab = app.S.subjects.find((s) => s.type === "Lab");
  const restoredZero = app.S.subjects.find((s) => s.type === "Zero-credit");
  assert.strictEqual(restoredLab.items.filter((i) => i.kind === "internal").length, 2,
    "old backup lab subject gains 2 internals");
  assert.strictEqual(restoredZero.items.map((i) => i.name).join(","),
    "Internal 1,Internal 2,Internal 3,Quiz",
    "old backup zero-credit gains internals + quiz");
  console.log("  ok - v1.4 internals migration once + old-backup restore");

  /* --- v1.4 not given by teacher + Submitted to faculty rename --- */
  assert(!html.includes("ma'am"), "no ma'am label anywhere in shipped page");
  storage = new Map();
  app = boot(storage);
  app.S = app.seed();
  app.unlocked = true;
  const ngTheory = app.S.subjects.filter((x) => x.type === "Theory")[0];
  const ngAba = ngTheory.items.find((i) => i.kind === "aba");
  ngAba.due = "2020-01-01"; /* long past due */
  app.openSubject(ngTheory.id);
  let ngHtml = app.document.getElementById("view").innerHTML;
  assert(ngHtml.includes("Submitted to faculty"), "renamed stage label rendered");
  assert(ngHtml.includes("Not given by teacher"), "not-given toggle on item card");
  app.toggleStage(ngAba.id, "submitted");
  assert.strictEqual(ngAba.submitted, true);
  app.toggleNotGiven(ngAba.id);
  assert.strictEqual(ngAba.notGiven, true, "marked not given");
  assert.strictEqual(ngAba.completed, false, "stages cleared");
  assert.strictEqual(ngAba.submitted, false);
  assert.strictEqual(ngAba.status, "pending");
  ngHtml = app.document.getElementById("view").innerHTML;
  assert(ngHtml.includes("chip not-given"), "muted not-given chip shown");
  assert(ngHtml.includes("Teacher has not given this yet"), "not-given note shown");
  assert(ngHtml.includes("Teacher gave it"), "unset action shown");
  assert(!ngHtml.includes("days overdue"), "past-due not-given item not shown overdue");
  const prog = app.subjectProgress(ngTheory);
  assert.strictEqual(prog.total, 9, "not-given excluded from progress total");
  assert.strictEqual(prog.notGiven, 1, "not-given counted separately");
  app.go("dashboard");
  ngHtml = app.document.getElementById("view").innerHTML;
  assert(ngHtml.includes("0/9 done"), "home row denominator excludes not-given");
  assert(ngHtml.includes("1 not given"), "home row shows not-given count");
  assert(!ngHtml.includes("Next actions"), "home still subjects only");
  /* unset -> pending again, stages unticked */
  app.openSubject(ngTheory.id);
  app.toggleNotGiven(ngAba.id);
  assert.strictEqual(ngAba.notGiven, false);
  assert.strictEqual(ngAba.status, "pending");
  assert.strictEqual(ngAba.completed, false);
  /* edit dialog checkbox */
  app.openEditItem(ngAba.id);
  const modalHtml = app.document.getElementById("modalRoot").innerHTML;
  assert(modalHtml.includes('id="eiNotGiven"'), "edit dialog has not-given checkbox");
  assert(modalHtml.includes("Submitted to faculty"), "edit dialog renamed label");
  app.document.getElementById("eiStatus").value = "pending";
  app.document.getElementById("eiNotGiven").checked = true;
  app.document.getElementById("eiCompleted").checked = true;
  app.document.getElementById("eiSubmitted").checked = true;
  app.document.getElementById("eiDue").value = "2020-01-01";
  app.document.getElementById("eiMarks").value = "";
  app.document.getElementById("eiNotes").value = "";
  app.saveItem(ngAba.id);
  assert.strictEqual(ngAba.notGiven, true, "edit dialog sets not given");
  assert.strictEqual(ngAba.completed, false, "edit dialog not-given clears stages");
  assert.strictEqual(ngAba.due, "2020-01-01", "due date kept");
  /* escaping with not-given item */
  ngAba.name = "ABA <script>alert(1)</script>";
  app.openSubject(ngTheory.id);
  ngHtml = app.document.getElementById("view").innerHTML;
  assert(!ngHtml.includes("<script>alert"), "not-given item name escaped");
  assert(ngHtml.includes("ABA &lt;script&gt;"), "escaped name present");
  console.log("  ok - v1.4 not given by teacher toggle/dialog/counts + faculty rename");

  /* --- v1.4.1: scroll preservation, marks auto-attended, module not-given --- */
  storage = new Map();
  app = boot(storage);
  app.S = app.seed();
  app.unlocked = true;
  const thSub = app.S.subjects.find((s) => s.type === "Theory");
  const mods = thSub.items.filter((i) => i.kind === "module");
  app.openSubject(thSub.id);
  assert.strictEqual(app.scrollY, 0, "navigation starts at top");
  app.scrollY = 640;
  app.setModuleStatus(mods[0].id, "attended");
  assert.strictEqual(mods[0].status, "attended");
  assert.strictEqual(app.scrollY, 640, "Attended tap preserves scroll (no jump to top)");
  assert.strictEqual(app.tab, "subject", "stays on subject detail");
  app.toggleNotGiven(mods[1].id);
  assert.strictEqual(mods[1].notGiven, true, "module test not-given toggle");
  assert.strictEqual(app.scrollY, 640, "not-given toggle preserves scroll");
  let mi = app.moduleInfo(thSub);
  assert.strictEqual(mi.total, 4, "not-given excluded from module denominator");
  assert.strictEqual(mi.notGiven, 1);
  assert.strictEqual(mi.warn, true, "warns: 4 given, only 1 attended");
  app.toggleNotGiven(mods[2].id);
  app.toggleNotGiven(mods[3].id);
  app.toggleNotGiven(mods[4].id);
  mi = app.moduleInfo(thSub);
  assert.strictEqual(mi.total, 1);
  assert.strictEqual(mi.warn, false, "no min-2 warning when fewer than 2 given");
  let thHtml = app.document.getElementById("view").innerHTML;
  assert(thHtml.includes("1 of 1 given attended"), "detail shows given-based module count");
  assert(thHtml.includes("4 not given by teacher yet"), "detail shows not-given count");
  assert(thHtml.includes("Teacher gave it — mark as given"), "mark-as-given button on module card");
  app.go("dashboard");
  assert.strictEqual(app.scrollY, 0, "navigation resets scroll to top");
  assert(app.document.getElementById("view").innerHTML.includes("Module tests 1/1"),
    "home module count excludes not-given");
  /* marks entry auto-attends; clearing keeps attended; empty save unchanged */
  const lab2 = app.S.subjects.find((s) => s.type === "Lab");
  const int1 = lab2.items.find((i) => i.name === "Internal 1");
  const int2 = lab2.items.find((i) => i.name === "Internal 2");
  app.openSubject(lab2.id);
  app.scrollY = 480;
  app.document.getElementById("marks-" + int1.id).value = "17/20";
  app.saveMarks(int1.id);
  assert.strictEqual(int1.status, "attended", "entering marks auto-marks attended");
  assert.strictEqual(app.scrollY, 480, "marks save preserves scroll");
  app.document.getElementById("marks-" + int1.id).value = "";
  app.saveMarks(int1.id);
  assert.strictEqual(int1.marks, "");
  assert.strictEqual(int1.status, "attended", "clearing marks keeps attended");
  app.document.getElementById("marks-" + int2.id).value = "";
  app.saveMarks(int2.id);
  assert.strictEqual(int2.status, "pending", "empty marks save leaves status unchanged");
  /* edit dialog: module marks auto-attend and clear not-given */
  app.openSubject(thSub.id);
  app.openEditItem(mods[1].id);
  assert(app.document.getElementById("modalRoot").innerHTML.includes('id="eiNotGiven"'),
    "module edit dialog has not-given checkbox");
  app.document.getElementById("eiStatus").value = "pending";
  app.document.getElementById("eiNotGiven").checked = true;
  app.document.getElementById("eiDue").value = "";
  app.document.getElementById("eiMarks").value = "15/20";
  app.document.getElementById("eiNotes").value = "";
  app.saveItem(mods[1].id);
  assert.strictEqual(mods[1].status, "attended", "dialog marks auto-attend module test");
  assert.strictEqual(mods[1].notGiven, false, "dialog marks clear not-given");
  assert.strictEqual(mods[1].marks, "15/20");
  console.log("  ok - v1.4.1 scroll preservation + marks auto-attended + module not-given");

  /* --- v1.4.1 recommended set + duplicate-button removal --- */
  const fsHtml = html;
  assert(!fsHtml.includes('data-tab="subjects"'), "no duplicate Subjects tab");
  assert.strictEqual((fsHtml.match(/data-tab=/g) || []).length, 3,
    "bottom nav has exactly Home/Tasks/Settings");
  assert(!fsHtml.includes("+ Add tracker item"),
    "no duplicate add-item button (FAB does it)");
  assert(!fsHtml.includes('"Lock now"'), "no duplicate Settings lock row (header lock stays)");
  storage = new Map();
  app = boot(storage);
  app.S = app.seed();
  app.unlocked = true;
  /* search subjects */
  app.subjectQuery = "computer";
  app.go("dashboard");
  homeHtml = app.document.getElementById("view").innerHTML;
  assert(homeHtml.includes("Computer Networks"), "search finds subject");
  assert(!homeHtml.includes("Automata Theory"), "search filters others out");
  assert(homeHtml.includes('id="subjectSearch"'), "search box on home");
  app.subjectQuery = "";
  /* badges: overdue + need-to-submit on home row */
  const badgeSub = app.S.subjects.find((s) => s.name === "Computer Networks");
  const badgeAba = badgeSub.items.find((i) => i.kind === "aba");
  badgeAba.due = "2020-01-01";
  const badgeCoursera = badgeSub.items.find((i) => i.kind === "coursera");
  badgeCoursera.completed = true;
  app.go("dashboard");
  homeHtml = app.document.getElementById("view").innerHTML;
  assert(homeHtml.includes("1 overdue"), "overdue badge on home row");
  assert(homeHtml.includes("1 to submit"), "need-to-submit badge on home row");
  /* undo stage toggle */
  app.openSubject(badgeSub.id);
  app.scrollY = 300;
  app.toggleStage(badgeAba.id, "completed");
  assert.strictEqual(badgeAba.completed, true);
  assert(app.document.getElementById("toastRoot").innerHTML.includes("Undo"),
    "toast offers Undo");
  app.doUndo();
  assert.strictEqual(badgeAba.completed, false, "undo reverts stage toggle");
  assert.strictEqual(app.scrollY, 300, "undo preserves scroll");
  /* item search + marks insight inside subject */
  const lab3 = app.S.subjects.find((s) => s.type === "Lab");
  const li1 = lab3.items.find((i) => i.name === "Internal 1");
  const li2 = lab3.items.find((i) => i.name === "Internal 2");
  li1.marks = "18/20"; li1.status = "attended";
  li2.marks = "16/20"; li2.status = "attended";
  app.openSubject(lab3.id);
  let detail = app.document.getElementById("view").innerHTML;
  assert(detail.includes("Internals &amp; quiz marks"), "marks insight card in subject");
  assert(detail.includes("Total 34/40"), "marks total: " + detail.slice(detail.indexOf("Total"), detail.indexOf("Total") + 30));
  assert(detail.includes("average 85%"), "marks average percent");
  app.itemQuery = "record";
  app.render();
  detail = app.document.getElementById("view").innerHTML;
  assert(detail.includes("Record Finalisation"), "item search finds record");
  assert(!detail.includes("Internal 1"), "item search filters internals out");
  app.itemQuery = "";
  /* due-date presets */
  app.openSubject(lab3.id);
  app.openEditItem(li1.id);
  assert(app.document.getElementById("modalRoot").innerHTML.includes("setDuePreset(7)"),
    "due preset buttons in edit dialog");
  app.setDuePreset(1);
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowStr = tomorrow.getFullYear() + "-"
    + String(tomorrow.getMonth() + 1).padStart(2, "0") + "-"
    + String(tomorrow.getDate()).padStart(2, "0");
  assert.strictEqual(app.document.getElementById("eiDue").value, tomorrowStr,
    "Tomorrow preset sets due date");
  app.setDuePreset(-1);
  assert.strictEqual(app.document.getElementById("eiDue").value, "", "Clear preset");
  app.closeModal();
  /* report flattening + content */
  badgeSub.name = "Computer Networks\n## Fake heading\n- injected";
  const report = app.buildReport();
  assert(!report.split("\n").some((l) => l.startsWith("## Fake")),
    "report cannot inject fake heading lines");
  assert(!report.split("\n").some((l) => l.trim() === "- injected"),
    "report cannot inject fake list lines");
  assert(report.includes("Module tests:"), "report has module attendance");
  assert(report.includes("Internal 1: Attended, marks 18/20"), "report has internals+marks");
  assert(report.includes("Open tasks:"), "report has tasks section");
  badgeSub.name = "Computer Networks";
  /* backup date note */
  assert.strictEqual(app.S.lastBackupAt, "");
  assert(app.backupNote().includes("No backup yet"), "backup reminder when none");
  app.S.lastBackupAt = app.todayStr();
  assert(app.backupNote().includes("today"), "backup note after backup");
  app.go("settings");
  const setHtml = app.document.getElementById("view").innerHTML;
  assert(setHtml.includes("Copy report for Muse"), "report row in settings");
  assert(setHtml.includes("Last backup: today"), "backup date shown in settings");
  /* task sorting: overdue pinned, then due, then priority */
  app.S.tasks = [
    { id: "a", title: "Future low", subjectId: "", due: "2999-01-01", priority: "low", done: false },
    { id: "b", title: "Overdue task", subjectId: "", due: "2020-01-01", priority: "low", done: false },
    { id: "c", title: "Same day low", subjectId: "", due: app.todayStr(), priority: "low", done: false },
    { id: "d", title: "Same day high", subjectId: "", due: app.todayStr(), priority: "high", done: false }
  ];
  app.taskFilter = "all";
  app.go("tasks");
  const taskHtml = app.document.getElementById("view").innerHTML;
  const order = ["Overdue task", "Same day high", "Same day low", "Future low"]
    .map((t) => taskHtml.indexOf(t));
  assert(order.every((v, i) => v >= 0 && (i === 0 || order[i - 1] < v)),
    "tasks sorted overdue > due > priority: " + order.join(","));
  /* report section: preview, CSV/HTML download content, escaping */
  badgeAba.submitted = true; badgeAba.completed = true;
  badgeAba.submittedAt = app.todayStr();
  badgeSub.name = "=HYPERLINK(evil)";
  const csv = app.buildReportCsv();
  assert(csv.includes("Submitted to faculty"), "csv header");
  assert(csv.includes('"\'=HYPERLINK(evil)"'), "csv formula-injection guard: " + csv.split("\r\n")[1]);
  assert(csv.includes('"Internal 1"') || csv.includes("Internal 1"), "csv has internals");
  const reportHtml = app.buildReportHtml();
  assert(reportHtml.includes("Final submissions"), "html report final submissions");
  assert(reportHtml.includes("Marks"), "html report marks table");
  assert(!reportHtml.includes("<script>alert"), "html report escapes");
  badgeSub.name = "Computer <script>alert(1)</script>";
  assert(!app.buildReportHtml().includes("<script>alert"), "html report escapes subject name");
  badgeSub.name = "Computer Networks";
  app.openReportPreview();
  const preview = app.document.getElementById("modalRoot").innerHTML;
  assert(preview.includes("Final submissions"), "preview shows final submissions");
  assert(preview.includes("Download CSV") && preview.includes("Download HTML"),
    "preview download buttons");
  let saved = null;
  app.ReportSaver = { saveReport: (f, m, c) => { saved = { f, m, c }; return true; } };
  app.downloadReport("csv");
  assert(saved && /^submission-report-\d{4}-\d{2}-\d{2}\.csv$/.test(saved.f),
    "download filename pattern: " + (saved && saved.f));
  assert.strictEqual(saved.m, "text/csv");
  assert(saved.c.includes("Subject"), "download content is csv report");
  app.downloadReport("html");
  assert(saved.f.endsWith(".html") && saved.m === "text/html", "html download");
  app.go("settings");
  const set2 = app.document.getElementById("view").innerHTML;
  assert(set2.includes("View report") && set2.includes("Download report (CSV)")
    && set2.includes("Download report (HTML)") && set2.includes("Copy report for Muse"),
    "settings Report section with distinct actions");
  /* editable completed/submitted dates */
  app.openSubject(badgeSub.id);
  app.scrollY = 222;
  app.setStageDate(badgeAba.id, "submitted", "2026-12-01");
  assert.strictEqual(badgeAba.submittedAt, "2026-12-01", "custom submitted date saved");
  assert.strictEqual(app.scrollY, 222, "date edit preserves scroll");
  assert(app.buildReportHtml().includes("1 Dec 2026")
    || app.buildReportHtml().includes("Dec 1, 2026"),
    "report uses chosen submitted date");
  assert(app.buildReportCsv().includes("2026-12-01"), "csv uses chosen submitted date");
  app.setStageDate(badgeAba.id, "submitted", "2026-02-31");
  assert.strictEqual(badgeAba.submittedAt, "2026-12-01", "invalid date rejected");
  app.setStageDate(badgeAba.id, "completed", "2026-11-28");
  assert.strictEqual(badgeAba.completedAt, "2026-11-28", "custom completed date saved");
  const detail2 = app.document.getElementById("view").innerHTML;
  assert(detail2.includes("Submitted date") && detail2.includes('value="2026-12-01"'),
    "submitted date field on item card");
  console.log("  ok - v1.4.1 search/badges/undo/presets/insight/report/backup-date/task-sort/dedupe");

  console.log("\nAll app-flow tests passed.");
  process.exit(0); /* app inactivity/countdown timers would keep Node alive */
})().catch((e) => { console.error(e); process.exit(1); });
