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
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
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

  console.log("\nAll app-flow tests passed.");
  process.exit(0); /* app inactivity/countdown timers would keep Node alive */
})().catch((e) => { console.error(e); process.exit(1); });
