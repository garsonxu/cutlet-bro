import { strict as assert } from "node:assert";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { makeHome, loadExtension } from "./_fixture";
import { homeClass } from "../homeScope";

makeHome();
const ctl = installVscodeStub();
ctl.roots = ["/w/demo"];
const ext = loadExtension();

test("a Claude tab cannot claim a same-title native Codex session", () => {
  const vscode = require("vscode");
  ctl.tabGroups = [{ isActive: true, tabs: [{
    input: new vscode.TabInputWebview("claudeVSCodePanel"), label: "Shared title", isActive: true,
  }] }];
  const result = ext.computeBindings([{
    session_id: "codex-native", title: "Shared title", engine: "codex", cwd: "/w/demo",
  }]);
  assert.equal(result.has("codex-native"), false);
});

test("Claude project directory rules cannot classify another native window", () => {
  for (const engine of ["codex", "dsh", "fourth"]) {
    assert.equal(homeClass({ engine, project_dir: "-w-demo" },
      { root: "/w/demo", real: "/w/demo", wts: [], folders: ["/w/demo"] }), null);
  }
});
