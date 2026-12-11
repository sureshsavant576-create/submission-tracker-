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
  sandbox.scrollTo = () => {};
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

  /* two-stage flow: Completed by me -> Submitted to ma'am */
  const cn = theory[0];
  const aba = cn.items.find((i) => i.kind === "aba");
  assert.strictEqual(aba.completed, false);
  assert.strictEqual(aba.submitted, false);
  app.openSubject(cn.id);
  let detailHtml = app.document.getElementById("view").innerHTML;
  assert(detailHtml.includes("Completed by me"), "stage 1 label rendered");
  assert(detailHtml.includes("Submitted to ma'am"), "stage 2 label rendered");
  app.toggleStage(aba.id, "completed");
  assert.strictEqual(aba.completed, true);
  assert.strictEqual(aba.completedAt, app.todayStr(), "completion date recorded");
  assert.strictEqual(aba.submitted, false);
  app.go("dashboard");
  let dashHtml = app.document.getElementById("view").innerHTML;
  assert(dashHtml.includes("Completed — need to submit to ma'am (1)"),
    "dashboard need-to-submit list shows the ABA");
  assert(dashHtml.includes("Need to submit"), "dashboard need-to-submit stat");
  app.openSubject(cn.id);
  app.toggleStage(aba.id, "submitted");
  assert.strictEqual(aba.submitted, true);
  assert.strictEqual(aba.submittedAt, app.todayStr(), "submission date recorded");
  assert.strictEqual(aba.status, "done");
  app.go("dashboard");
  dashHtml = app.document.getElementById("view").innerHTML;
  assert(!dashHtml.includes("need to submit to ma'am (1)"), "submitted item leaves need-to-submit list");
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
    "legacy done does NOT assume Submitted to ma'am");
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
  assert(app.document.getElementById("view").innerHTML.includes("need to submit"),
    "dashboard renders after repair");
  /* render error -> recoverable screen, not a blank app */
  const goodSubjects = app.S.subjects;
  app.S.subjects = [null];
  app.go("dashboard");
  const errHtml = app.document.getElementById("view").innerHTML;
  assert(errHtml.includes("Something went wrong"), "render error shows recovery screen");
  assert(errHtml.includes("Try again"), "recovery screen offers retry");
  app.S.subjects = goodSubjects;
  app.go("dashboard");
  assert(app.document.getElementById("view").innerHTML.includes("Overall progress"),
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
  for (const tabName of ["dashboard", "subjects", "tasks", "settings"]) {
    app.go(tabName);
    const html = app.document.getElementById("view").innerHTML;
    assert(html.length > 100, tabName + " renders");
    assert(!html.includes("<script>alert"), tabName + " escapes subject name");
    assert(!html.includes("<b>Task</b>"), tabName + " escapes task title");
  }
  assert(app.document.getElementById("view").innerHTML.includes("v1.3"),
    "settings shows v1.3");
  app.openSubject("evil");
  let uiHtml = app.document.getElementById("view").innerHTML;
  assert(uiHtml.includes('aria-label="Module test status"'), "module segmented control rendered");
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

  console.log("\nAll app-flow tests passed.");
  process.exit(0); /* app inactivity/countdown timers would keep Node alive */
})().catch((e) => { console.error(e); process.exit(1); });
